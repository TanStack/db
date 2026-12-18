import { describe, expect, it } from 'vitest'
import { render, renderHook, waitFor } from '@solidjs/testing-library'
import {
  Query,
  createCollection,
  createLiveQueryCollection,
  eq,
  gt,
  include,
  toArray,
} from '@tanstack/db'
import { For, createRoot, createSignal } from 'solid-js'
import { useLiveQuery } from '../src/useLiveQuery'
import { mockSyncCollectionOptions } from '../../db/tests/utils'
import type { Accessor } from 'solid-js'

type Person = {
  id: string
  name: string
  age: number
  email: string
  isActive: boolean
  team: string
}

type Issue = {
  id: string
  title: string
  description: string
  userId: string
}

const initialPersons: Array<Person> = [
  {
    id: `1`,
    name: `John Doe`,
    age: 30,
    email: `john.doe@example.com`,
    isActive: true,
    team: `team1`,
  },
  {
    id: `2`,
    name: `Jane Doe`,
    age: 25,
    email: `jane.doe@example.com`,
    isActive: true,
    team: `team2`,
  },
  {
    id: `3`,
    name: `John Smith`,
    age: 35,
    email: `john.smith@example.com`,
    isActive: true,
    team: `team1`,
  },
]

const initialIssues: Array<Issue> = [
  {
    id: `1`,
    title: `Issue 1`,
    description: `Issue 1 description`,
    userId: `1`,
  },
  {
    id: `2`,
    title: `Issue 2`,
    description: `Issue 2 description`,
    userId: `2`,
  },
  {
    id: `3`,
    title: `Issue 3`,
    description: `Issue 3 description`,
    userId: `1`,
  },
]

describe(`Query Collections`, () => {
  it(`should work with basic collection and select`, async () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `test-persons`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    const rendered = renderHook(() => {
      return useLiveQuery((q) =>
        q
          .from({ persons: collection })
          .where(({ persons }) => gt(persons.age, 30))
          .select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
            age: persons.age,
          })),
      )
    })

    // Wait for collection to sync and state to update
    await waitFor(() => {
      expect(rendered.result.state.size).toBe(1) // Only John Smith (age 35)
    })
    expect(rendered.result()).toHaveLength(1)

    const johnSmith = rendered.result()[0]
    expect(johnSmith).toMatchObject({
      id: `3`,
      name: `John Smith`,
      age: 35,
    })
  })

  it(`should join collections and return combined results with live updates`, async () => {
    // Create person collection
    const personCollection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `person-collection-test`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    // Create issue collection
    const issueCollection = createCollection(
      mockSyncCollectionOptions<Issue>({
        id: `issue-collection-test`,
        getKey: (issue: Issue) => issue.id,
        initialData: initialIssues,
      }),
    )

    const { result } = renderHook(() => {
      return useLiveQuery((q) =>
        q
          .from({ issues: issueCollection })
          .join({ persons: personCollection }, ({ issues, persons }) =>
            eq(issues.userId, persons.id),
          )
          .select(({ issues, persons }) => ({
            id: issues.id,
            title: issues.title,
            name: persons.name,
          })),
      )
    })

    // Wait for collections to sync
    await waitFor(() => {
      expect(result.state.size).toBe(3)
    })

    // Verify that we have the expected joined results

    expect(result.state.get(`["1","1"]`)).toMatchObject({
      id: `1`,
      name: `John Doe`,
      title: `Issue 1`,
    })

    expect(result.state.get(`["2","2"]`)).toMatchObject({
      id: `2`,
      name: `Jane Doe`,
      title: `Issue 2`,
    })

    expect(result.state.get(`["3","1"]`)).toMatchObject({
      id: `3`,
      name: `John Doe`,
      title: `Issue 3`,
    })

    // Add a new issue for user 2
    issueCollection.utils.begin()
    issueCollection.utils.write({
      type: `insert`,
      value: {
        id: `4`,
        title: `Issue 4`,
        description: `Issue 4 description`,
        userId: `2`,
      },
    })
    issueCollection.utils.commit()

    await waitFor(() => {
      expect(result.state.size).toBe(4)
    })
    expect(result.state.get(`["4","2"]`)).toMatchObject({
      id: `4`,
      name: `Jane Doe`,
      title: `Issue 4`,
    })

    // Update an issue we're already joined with
    issueCollection.utils.begin()
    issueCollection.utils.write({
      type: `update`,
      value: {
        id: `2`,
        title: `Updated Issue 2`,
        description: `Issue 2 description`,
        userId: `2`,
      },
    })
    issueCollection.utils.commit()

    await waitFor(() => {
      // The updated title should be reflected in the joined results
      expect(result.state.get(`["2","2"]`)).toMatchObject({
        id: `2`,
        name: `Jane Doe`,
        title: `Updated Issue 2`,
      })
    })

    // Delete an issue
    issueCollection.utils.begin()
    issueCollection.utils.write({
      type: `delete`,
      value: {
        id: `3`,
        title: `Issue 3`,
        description: `Issue 3 description`,
        userId: `1`,
      },
    })
    issueCollection.utils.commit()

    await waitFor(() => {
      // After deletion, issue 3 should no longer have a joined result
      expect(result.state.get(`["3","1"]`)).toBeUndefined()
      expect(result.state.size).toBe(3)
    })
  })

  it(`should accept pre-created live query collection`, async () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `pre-created-collection-test`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    // Create a live query collection beforehand
    const liveQueryCollection = createLiveQueryCollection({
      query: (q) =>
        q
          .from({ persons: collection })
          .where(({ persons }) => gt(persons.age, 30))
          .select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
            age: persons.age,
          })),
      startSync: true,
    })

    const { result } = renderHook(() => {
      return useLiveQuery(() => liveQueryCollection)
    })

    // Wait for collection to sync and state to update
    await waitFor(() => {
      expect(result.state.size).toBe(1) // Only John Smith (age 35)
    })
    expect(result()).toHaveLength(1)

    const johnSmith = result()[0]
    expect(johnSmith).toMatchObject({
      id: `3`,
      name: `John Smith`,
      age: 35,
    })

    // Verify that the returned collection is the same instance
    expect(result.collection).toBe(liveQueryCollection)
  })

  it(`should switch to a different pre-created live query collection when changed`, async () => {
    return createRoot(async (dispose) => {
      const collection1 = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `collection-1`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const collection2 = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `collection-2`,
          getKey: (person: Person) => person.id,
          initialData: [
            {
              id: `4`,
              name: `Alice Cooper`,
              age: 45,
              email: `alice.cooper@example.com`,
              isActive: true,
              team: `team3`,
            },
            {
              id: `5`,
              name: `Bob Dylan`,
              age: 50,
              email: `bob.dylan@example.com`,
              isActive: true,
              team: `team3`,
            },
          ],
        }),
      )

      // Create two different live query collections
      const liveQueryCollection1 = createLiveQueryCollection({
        query: (q) =>
          q
            .from({ persons: collection1 })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        startSync: true,
      })

      const liveQueryCollection2 = createLiveQueryCollection({
        query: (q) =>
          q
            .from({ persons: collection2 })
            .where(({ persons }) => gt(persons.age, 40))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        startSync: true,
      })

      const [collection, setCollection] = createSignal(liveQueryCollection1)
      const rendered = renderHook(
        (props: { collection: Accessor<any> }) => {
          return useLiveQuery(props.collection)
        },
        { initialProps: [{ collection: collection }] },
      )

      // Wait for first collection to sync
      await waitFor(() => {
        expect(rendered.result.state.size).toBe(1) // Only John Smith from collection1
      })
      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })
      expect(rendered.result.collection).toBe(liveQueryCollection1)

      // Switch to the second collection
      setCollection(liveQueryCollection2)

      // Wait for second collection to sync
      await waitFor(() => {
        expect(rendered.result.state.size).toBe(2) // Alice and Bob from collection2
      })
      expect(rendered.result.state.get(`4`)).toMatchObject({
        id: `4`,
        name: `Alice Cooper`,
      })
      expect(rendered.result.state.get(`5`)).toMatchObject({
        id: `5`,
        name: `Bob Dylan`,
      })
      expect(rendered.result.collection).toBe(liveQueryCollection2)

      // Verify we no longer have data from the first collection
      expect(rendered.result.state.get(`3`)).toBeUndefined()

      dispose()
    })
  })

  it(`should accept a config object with a pre-built QueryBuilder instance`, async () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `test-persons-config-querybuilder`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    // Create a QueryBuilder instance beforehand
    const queryBuilder = new Query()
      .from({ persons: collection })
      .where(({ persons }) => gt(persons.age, 30))
      .select(({ persons }) => ({
        id: persons.id,
        name: persons.name,
        age: persons.age,
      }))

    const { result } = renderHook(() => {
      return useLiveQuery(() => ({ query: queryBuilder }))
    })

    // Wait for collection to sync and state to update
    await waitFor(() => {
      expect(result.state.size).toBe(1) // Only John Smith (age 35)
    })
    expect(result()).toHaveLength(1)

    const johnSmith = result()[0]
    expect(johnSmith).toMatchObject({
      id: `3`,
      name: `John Smith`,
      age: 35,
    })
  })
  describe(`Fine-grained reactivity`, () => {
    it(`should maintain correct array ordering after inserts`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `insert-order-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )
      })

      await waitFor(() => {
        expect(rendered.result().length).toBe(3)
      })

      // Insert a person with id "0" (should sort before "1")
      collection.utils.begin()
      collection.utils.write({
        type: `insert`,
        value: {
          id: `0`,
          name: `Zero Person`,
          age: 20,
          email: `zero@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      await waitFor(() => {
        expect(rendered.result().length).toBe(4)
      })

      // Verify the order matches the collection's sorted order (by key)
      const keys = rendered.result().map((p: any) => p.id)
      expect(keys).toEqual([`0`, `1`, `2`, `3`])
    })

    it(`should maintain correct array ordering after deletes`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `delete-order-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )
      })

      await waitFor(() => {
        expect(rendered.result().length).toBe(3)
      })

      // Delete person 2 (middle element)
      collection.utils.begin()
      collection.utils.write({
        type: `delete`,
        value: {
          id: `2`,
          name: `Jane Doe`,
          age: 25,
          email: `jane.doe@example.com`,
          isActive: true,
          team: `team2`,
        },
      })
      collection.utils.commit()

      await waitFor(() => {
        expect(rendered.result().length).toBe(2)
      })

      // Verify remaining items are in correct order
      const keys = rendered.result().map((p: any) => p.id)
      expect(keys).toEqual([`1`, `3`])
    })

    it(`should reflect optimistic inserts in the data array and reconcile after sync`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `optimistic-insert-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )
      })

      await waitFor(() => {
        expect(rendered.result().length).toBe(3)
      })

      // Optimistic insert (collection.insert triggers onInsert which awaits resolveSync)
      const tx = collection.insert({
        id: `4`,
        name: `Kyle Doe`,
        age: 40,
        email: `kyle.doe@example.com`,
        isActive: true,
        team: `team1`,
      })

      // Optimistic state should appear immediately in the data array
      await waitFor(() => {
        expect(rendered.result().length).toBe(4)
      })
      expect(rendered.result.state.get(`4`)).toMatchObject({
        id: `4`,
        name: `Kyle Doe`,
      })

      // Verify data array contains the optimistic item
      const ids = rendered.result().map((p: any) => p.id)
      expect(ids).toContain(`4`)

      // Now sync the data from the server (simulating server confirming the insert)
      collection.utils.begin()
      collection.utils.write({
        type: `insert`,
        value: {
          id: `4`,
          name: `Kyle Doe`,
          age: 40,
          email: `kyle.doe@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      // Resolve the pending sync to complete the transaction
      collection.utils.resolveSync()
      await tx.when(`settled`)

      // After sync, should still have 4 items (no duplicates)
      await waitFor(() => {
        expect(rendered.result().length).toBe(4)
      })
      expect(rendered.result.state.size).toBe(4)

      // Verify correct ordering
      const finalIds = rendered.result().map((p: any) => p.id)
      expect(finalIds).toEqual([`1`, `2`, `3`, `4`])
    })

    it(`should reflect optimistic updates in the data array and reconcile after sync`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `optimistic-update-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
            age: persons.age,
          })),
        )
      })

      await waitFor(() => {
        expect(rendered.result().length).toBe(3)
      })

      // Optimistic update
      const tx = collection.update(`1`, (draft) => {
        draft.name = `John Updated`
      })

      // Optimistic state should be reflected immediately
      await waitFor(() => {
        expect(rendered.result.state.get(`1`)).toMatchObject({
          id: `1`,
          name: `John Updated`,
        })
      })

      // Check the data array also has the update
      const person1 = rendered.result().find((p: any) => p.id === `1`)
      expect(person1).toMatchObject({ id: `1`, name: `John Updated` })

      // Total items should remain 3
      expect(rendered.result().length).toBe(3)

      // Now sync the update from the server
      collection.utils.begin()
      collection.utils.write({
        type: `update`,
        value: {
          id: `1`,
          name: `John Updated`,
          age: 30,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      // Resolve the pending sync
      collection.utils.resolveSync()
      await tx.when(`settled`)

      // After sync, should still have 3 items with the update persisted
      await waitFor(() => {
        expect(rendered.result().length).toBe(3)
      })
      expect(rendered.result.state.get(`1`)).toMatchObject({
        id: `1`,
        name: `John Updated`,
      })

      // Verify ordering is preserved
      const finalIds = rendered.result().map((p: any) => p.id)
      expect(finalIds).toEqual([`1`, `2`, `3`])
    })

    it(`should reflect optimistic deletes in the data array and reconcile after sync`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `optimistic-delete-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )
      })

      await waitFor(() => {
        expect(rendered.result().length).toBe(3)
      })

      // Optimistic delete
      const tx = collection.delete(`2`)

      // Optimistic state should remove the item immediately
      await waitFor(() => {
        expect(rendered.result().length).toBe(2)
      })
      expect(rendered.result.state.get(`2`)).toBeUndefined()

      // Verify data array no longer contains person 2
      const ids = rendered.result().map((p: any) => p.id)
      expect(ids).not.toContain(`2`)
      expect(ids).toEqual([`1`, `3`])

      // Now sync the delete from the server
      collection.utils.begin()
      collection.utils.write({
        type: `delete`,
        value: {
          id: `2`,
          name: `Jane Doe`,
          age: 25,
          email: `jane.doe@example.com`,
          isActive: true,
          team: `team2`,
        },
      })
      collection.utils.commit()

      // Resolve the pending sync
      collection.utils.resolveSync()
      await tx.when(`settled`)

      // After sync, should still have 2 items
      await waitFor(() => {
        expect(rendered.result().length).toBe(2)
      })
      expect(rendered.result.state.size).toBe(2)

      // Verify correct ordering
      const finalIds = rendered.result().map((p: any) => p.id)
      expect(finalIds).toEqual([`1`, `3`])
    })

    it(`should handle multiple concurrent optimistic operations`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `optimistic-concurrent-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )
      })

      await waitFor(() => {
        expect(rendered.result().length).toBe(3)
      })

      // Optimistic insert
      const txInsert = collection.insert({
        id: `4`,
        name: `Kyle Doe`,
        age: 40,
        email: `kyle.doe@example.com`,
        isActive: true,
        team: `team1`,
      })

      // Optimistic update on an existing item
      // Both onInsert and onUpdate share the same awaitSync() promise
      const txUpdate = collection.update(`1`, (draft) => {
        draft.name = `John Updated`
      })

      // Both optimistic changes should be reflected
      await waitFor(() => {
        expect(rendered.result().length).toBe(4)
        expect(rendered.result.state.get(`1`)).toMatchObject({
          name: `John Updated`,
        })
        expect(rendered.result.state.get(`4`)).toMatchObject({
          name: `Kyle Doe`,
        })
      })

      // Verify the data array reflects both changes
      const person1 = rendered.result().find((p: any) => p.id === `1`)
      expect(person1).toMatchObject({ name: `John Updated` })
      const person4 = rendered.result().find((p: any) => p.id === `4`)
      expect(person4).toMatchObject({ name: `Kyle Doe` })

      // Sync both changes from the server in a single batch
      collection.utils.begin()
      collection.utils.write({
        type: `insert`,
        value: {
          id: `4`,
          name: `Kyle Doe`,
          age: 40,
          email: `kyle.doe@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.write({
        type: `update`,
        value: {
          id: `1`,
          name: `John Updated`,
          age: 30,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      // Resolve the shared sync promise — both onInsert and onUpdate complete
      collection.utils.resolveSync()
      await txInsert.when(`settled`)
      await txUpdate.when(`settled`)

      // After sync complete, should have 4 items with correct data
      await waitFor(() => {
        expect(rendered.result().length).toBe(4)
      })
      expect(rendered.result.state.size).toBe(4)
      expect(rendered.result.state.get(`1`)).toMatchObject({
        name: `John Updated`,
      })
      expect(rendered.result.state.get(`4`)).toMatchObject({
        name: `Kyle Doe`,
      })

      // Verify ordering
      const finalIds = rendered.result().map((p: any) => p.id)
      expect(finalIds).toEqual([`1`, `2`, `3`, `4`])
    })

    it(`keeps custom-key rows distinct when an update changes rendered order`, async () => {
      type CustomKeyItem = {
        _id: string
        name: string
      }

      const initialItems: Array<CustomKeyItem> = [
        { _id: `bob1`, name: `Bob` },
        { _id: `kevin1`, name: `Kevin` },
        { _id: `stuart1`, name: `Stuart` },
      ]
      const reference = new Map(
        initialItems.map((item) => [item._id, { ...item }]),
      )
      const expectedRows = () =>
        Array.from(reference.values())
          .sort(
            (left, right) =>
              left.name.localeCompare(right.name) ||
              left._id.localeCompare(right._id),
          )
          .map((item) => ({
            key: item._id,
            text: `${item._id}:${item.name}`,
          }))
      const collection = createCollection(
        mockSyncCollectionOptions<CustomKeyItem>({
          id: `custom-key-rendered-reorder`,
          getKey: (item) => item._id,
          initialData: initialItems.map((item) => ({ ...item })),
        }),
      )
      const renderedKeys: Array<string | number> = []
      const initialNodes = new Map<string, HTMLLIElement>()
      const initialTokens = new Map<string, string>()
      let tokenSequence = 0

      function TestComponent() {
        const query = useLiveQuery((q) =>
          q
            .from({ items: collection })
            .orderBy(({ items }) => items.name, `asc`),
        )

        return (
          <ol
            data-testid="custom-key-list"
            data-ready={query.isReady ? `true` : `false`}
          >
            <For each={query()}>
              {(item) => {
                renderedKeys.push(item.$key)
                const keyAtCreation = item._id
                const token = `mapper-${++tokenSequence}`
                if (!initialTokens.has(keyAtCreation)) {
                  initialTokens.set(keyAtCreation, token)
                }
                return (
                  <li
                    ref={(node) => {
                      if (!initialNodes.has(keyAtCreation)) {
                        initialNodes.set(keyAtCreation, node)
                      }
                    }}
                    data-row-key={item.$key}
                    data-token={token}
                  >
                    {item._id}:{item.name}
                  </li>
                )
              }}
            </For>
          </ol>
        )
      }

      const rendered = render(() => <TestComponent />)
      const readRenderedRows = () =>
        Array.from(rendered.getByTestId(`custom-key-list`).children).map(
          (element) => ({
            key: element.getAttribute(`data-row-key`),
            text: element.textContent,
            token: element.getAttribute(`data-token`),
            node: element,
          }),
        )
      const readRenderedValues = () =>
        readRenderedRows().map(({ key, text }) => ({ key, text }))
      const expectedIdentityRows = () =>
        expectedRows().map(({ key }) => ({
          key,
          token: initialTokens.get(key),
          retainedOwnNode: true,
        }))

      await waitFor(() => {
        expect(rendered.getByTestId(`custom-key-list`).dataset.ready).toBe(
          `true`,
        )
        expect(renderedKeys).toEqual([`bob1`, `kevin1`, `stuart1`])
        expect(readRenderedValues()).toEqual(expectedRows())
      })

      const updatedItem = { _id: `stuart1`, name: `Alvin` }
      reference.set(updatedItem._id, { ...updatedItem })
      collection.utils.begin()
      collection.utils.write({ type: `update`, value: updatedItem })
      collection.utils.commit()

      await waitFor(() => {
        expect(collection.get(`stuart1`)?.name).toBe(`Alvin`)
        expect(readRenderedValues()).toEqual(expectedRows())
        expect(
          readRenderedRows().map(({ key, token, node }) => ({
            key,
            token,
            retainedOwnNode: node === initialNodes.get(key!),
          })),
        ).toEqual(expectedIdentityRows())
      })
    })

    it(`keeps union rows with colliding public keys tied to their live result identities`, async () => {
      type UnionItem = {
        id: string
        label: string
      }

      const left = createCollection(
        mockSyncCollectionOptions<UnionItem>({
          id: `solid-colliding-union-left`,
          getKey: (item) => item.id,
          initialData: [{ id: `shared`, label: `Left` }],
        }),
      )
      const right = createCollection(
        mockSyncCollectionOptions<UnionItem>({
          id: `solid-colliding-union-right`,
          getKey: (item) => item.id,
          initialData: [{ id: `shared`, label: `Right` }],
        }),
      )
      const live = createLiveQueryCollection((q) =>
        q.unionAll(q.from({ left }), q.from({ right })),
      )
      const initialNodes = new Map<string, HTMLLIElement>()
      const initialTokens = new Map<string, string>()
      let tokenSequence = 0

      function TestComponent() {
        const query = useLiveQuery(() => live)
        return (
          <ol
            data-testid="colliding-union-list"
            data-ready={query.isReady ? `true` : `false`}
            data-hook-count={query().length}
          >
            <For each={query()}>
              {(item) => {
                const labelAtCreation = item.label
                const token = `mapper-${++tokenSequence}`
                if (!initialTokens.has(labelAtCreation)) {
                  initialTokens.set(labelAtCreation, token)
                }
                return (
                  <li
                    ref={(node) => {
                      if (!initialNodes.has(labelAtCreation)) {
                        initialNodes.set(labelAtCreation, node)
                      }
                    }}
                    data-label={item.label}
                    data-token={token}
                    data-upstream-key={item.$key}
                  >
                    {item.label}
                  </li>
                )
              }}
            </For>
          </ol>
        )
      }

      const rendered = render(() => <TestComponent />)
      const list = () => rendered.getByTestId(`colliding-union-list`)
      const renderedRows = () =>
        Array.from(list().children).map((element) => ({
          label: element.getAttribute(`data-label`),
          text: element.textContent,
          token: element.getAttribute(`data-token`),
          upstreamKey: element.getAttribute(`data-upstream-key`),
          node: element,
        }))

      await waitFor(() => {
        expect(list().dataset.ready).toBe(`true`)
        expect(list().dataset.hookCount).toBe(`2`)
        expect(
          renderedRows().map(({ label, text, upstreamKey }) => ({
            label,
            text,
            upstreamKey,
          })),
        ).toEqual([
          { label: `Left`, text: `Left`, upstreamKey: `shared` },
          { label: `Right`, text: `Right`, upstreamKey: `shared` },
        ])
      })

      const initialLiveRows = [...live.entries()].map(([resultKey, item]) => ({
        resultKey,
        label: item.label,
        upstreamKey: item.$key,
      }))
      expect(
        new Set(initialLiveRows.map(({ resultKey }) => resultKey)).size,
      ).toBe(2)
      expect(initialLiveRows.map(({ upstreamKey }) => upstreamKey)).toEqual([
        `shared`,
        `shared`,
      ])

      left.utils.begin()
      left.utils.write({
        type: `delete`,
        value: { id: `shared`, label: `Left` },
      })
      left.utils.commit()

      await waitFor(() => {
        expect(live.toArray.map(({ label }) => label)).toEqual([`Right`])
        expect(list().dataset.hookCount).toBe(`1`)
        expect(
          renderedRows().map(({ label, text, token, node }) => ({
            label,
            text,
            token,
            retainedOwnNode: node === initialNodes.get(label!),
          })),
        ).toEqual([
          {
            label: `Right`,
            text: `Right`,
            token: initialTokens.get(`Right`),
            retainedOwnNode: true,
          },
        ])
      })

      rendered.unmount()
      expect(rendered.container.childElementCount).toBe(0)
    })
  })

  describe(`findOne`, () => {
    it(`should return a single row with query builder`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-qb`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => eq(c.id, `3`))
            .findOne(),
        )
      })

      // Wait for collection to sync
      await waitFor(() => {
        expect(rendered.result.state.size).toBe(1)
      })

      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })

      expect(rendered.result()).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })
    })

    it(`should return a single row with config object`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-config`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery(() => ({
          query: (q: any) =>
            q
              .from({ collection })
              .where(({ collection: c }: any) => eq(c.id, `3`))
              .findOne(),
        }))
      })

      // Wait for collection to sync
      await waitFor(() => {
        expect(rendered.result.state.size).toBe(1)
      })

      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })

      expect(rendered.result()).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })
    })

    it(`should return a single row with pre-created collection`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-collection`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const liveQueryCollection = createLiveQueryCollection({
        query: (q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => eq(c.id, `3`))
            .findOne(),
      })

      const rendered = renderHook(() => {
        return useLiveQuery(() => liveQueryCollection)
      })

      // Wait for collection to sync
      await waitFor(() => {
        expect(rendered.result.state.size).toBe(1)
      })

      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })

      expect(rendered.result()).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })
    })
  })

  it(`remounts overlapping row keys when switching collection identity`, async () => {
    type SwitchItem = { id: string; label: string }
    const first = createCollection(
      mockSyncCollectionOptions<SwitchItem>({
        id: `solid-overlapping-switch-first`,
        getKey: (item) => item.id,
        initialData: [{ id: `shared`, label: `First` }],
      }),
    )
    const second = createCollection(
      mockSyncCollectionOptions<SwitchItem>({
        id: `solid-overlapping-switch-second`,
        getKey: (item) => item.id,
        initialData: [{ id: `shared`, label: `Second` }],
      }),
    )
    first.startSyncImmediate()
    second.startSyncImmediate()

    const [current, setCurrent] = createSignal<typeof first | typeof second>(
      first,
    )
    let mount = 0
    const rendered = render(() => {
      const result = useLiveQuery(current)
      return (
        <ol data-testid="overlapping-switch-list">
          <For each={result()}>
            {(item) => {
              const token = `mount-${++mount}`
              return (
                <li data-token={token} data-row-key={item.id}>
                  {item.label}
                </li>
              )
            }}
          </For>
        </ol>
      )
    })
    const row = () =>
      rendered.getByTestId(`overlapping-switch-list`).children[0] as
        HTMLLIElement | undefined

    try {
      await waitFor(() => expect(row()?.textContent).toBe(`First`))
      const firstNode = row()
      const firstToken = firstNode?.dataset.token

      setCurrent(second)

      await waitFor(() => expect(row()?.textContent).toBe(`Second`))
      expect(row()).not.toBe(firstNode)
      expect(row()?.dataset.token).not.toBe(firstToken)
      expect(mount).toBe(2)
    } finally {
      rendered.unmount()
      await first.cleanup()
      await second.cleanup()
    }
  })
})

type Project = {
  id: number
  name: string
}

type ProjectIssue = {
  id: number
  projectId: number
  title: string
}

function includedIssues(value: unknown): Array<ProjectIssue> {
  if (Array.isArray(value)) {
    return value as Array<ProjectIssue>
  }
  if (
    value !== null &&
    typeof value === `object` &&
    `toArray` in value &&
    Array.isArray(value.toArray)
  ) {
    return value.toArray as Array<ProjectIssue>
  }
  return []
}

describe(`includes subqueries`, () => {
  it(`populates an initially empty collection include after its first child insert`, async () => {
    const projects = createCollection(
      mockSyncCollectionOptions<Project>({
        id: `includes-solid-empty-projects`,
        getKey: (project) => project.id,
        initialData: [{ id: 1, name: `Alpha` }],
      }),
    )
    const issues = createCollection(
      mockSyncCollectionOptions<ProjectIssue>({
        id: `includes-solid-empty-issues`,
        getKey: (issue) => issue.id,
        initialData: [],
      }),
    )

    const rendered = renderHook(() =>
      useLiveQuery((q) =>
        q.from({ project: projects }).select(({ project }) => ({
          id: project.id,
          issues: include(
            q
              .from({ issue: issues })
              .where(({ issue }) => eq(issue.projectId, project.id))
              .select(({ issue }) => ({
                id: issue.id,
                projectId: issue.projectId,
                title: issue.title,
              })),
          ),
        })),
      ),
    )

    await waitFor(() => {
      expect(rendered.result.isReady).toBe(true)
      expect(includedIssues(rendered.result()[0]?.issues)).toEqual([])
    })

    issues.utils.begin()
    issues.utils.write({
      type: `insert`,
      value: { id: 10, projectId: 1, title: `Bug in Alpha` },
    })
    issues.utils.commit()

    await waitFor(() => {
      expect(
        includedIssues(rendered.result()[0]?.issues).map(
          (issue) => issue.title,
        ),
      ).toEqual([`Bug in Alpha`])
    })
  })

  it(`updates a rendered array include after a child insert`, async () => {
    const projects = createCollection(
      mockSyncCollectionOptions<Project>({
        id: `includes-solid-array-projects`,
        getKey: (project) => project.id,
        initialData: [
          { id: 1, name: `Alpha` },
          { id: 2, name: `Beta` },
        ],
      }),
    )
    const issues = createCollection(
      mockSyncCollectionOptions<ProjectIssue>({
        id: `includes-solid-array-issues`,
        getKey: (issue) => issue.id,
        initialData: [
          { id: 10, projectId: 1, title: `Bug in Alpha` },
          { id: 20, projectId: 2, title: `Bug in Beta` },
        ],
      }),
    )

    function TestComponent() {
      const query = useLiveQuery((q) =>
        q.from({ project: projects }).select(({ project }) => ({
          id: project.id,
          issueTitles: toArray(
            q
              .from({ issue: issues })
              .where(({ issue }) => eq(issue.projectId, project.id))
              .select(({ issue }) => ({
                id: issue.id,
                title: issue.title,
              })),
          ),
        })),
      )

      return (
        <For each={query()}>
          {(project) => (
            <p data-testid={`project-${project.id}`}>
              {project.issueTitles.map((issue) => issue.title).join(`|`)}
            </p>
          )}
        </For>
      )
    }

    const rendered = render(() => <TestComponent />)
    await waitFor(() => {
      expect(rendered.getByTestId(`project-1`).textContent).toBe(`Bug in Alpha`)
    })

    issues.utils.begin()
    issues.utils.write({
      type: `insert`,
      value: { id: 11, projectId: 1, title: `Feature for Alpha` },
    })
    issues.utils.commit()

    await waitFor(() => {
      expect(rendered.getByTestId(`project-1`).textContent).toBe(
        `Bug in Alpha|Feature for Alpha`,
      )
    })
  })
})
