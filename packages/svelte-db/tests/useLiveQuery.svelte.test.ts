import { types } from 'node:util'
import {
  BaseQueryBuilder,
  DbClient,
  count,
  createCollection,
  createLiveQueryCollection,
  eq,
  getLiveQueryHash,
  getStableValueHash,
  gt,
} from '@tanstack/db'
import { afterEach, describe, expect, it } from 'vitest'
import { flushSync } from 'svelte'
import { useLiveQuery } from '../src/useLiveQuery.svelte.js'
import { mockSyncCollectionOptions } from '../../db/tests/utils'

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
  it(`includes the query in legacy dependency-array SSR identity`, () => {
    const client = new DbClient()
    const collection = createCollection<Person>({
      id: `svelte-legacy-query-identity`,
      getKey: (person) => person.id,
      startSync: false,
      sync: { sync: () => {} },
    })
    const firstPrepared = new BaseQueryBuilder().from({ people: collection })
    const secondPrepared = new BaseQueryBuilder()
      .from({ people: collection })
      .where(({ people }) => gt(people.age, 30))
    const firstHash = getStableValueHash(
      [`deps`, [1], getLiveQueryHash({ query: firstPrepared })],
      `queryKey`,
    )
    const secondHash = getStableValueHash(
      [`deps`, [1], getLiveQueryHash({ query: secondPrepared })],
      `queryKey`,
    )
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: firstHash,
          dehydratedAt: 1,
          snapshot: {
            rows: [
              { key: `first`, value: { ...initialPersons[0]!, id: `first` } },
            ],
          },
        },
        {
          queryHash: secondHash,
          dehydratedAt: 1,
          snapshot: {
            rows: [
              { key: `second`, value: { ...initialPersons[2]!, id: `second` } },
            ],
          },
        },
      ],
    })
    let firstId: string | undefined
    let secondId: string | undefined

    cleanup = $effect.root(() => {
      const first = useLiveQuery(
        { client, query: (q) => q.from({ people: collection }) },
        [() => 1],
      )
      const second = useLiveQuery(
        {
          client,
          query: (q) =>
            q
              .from({ people: collection })
              .where(({ people }) => gt(people.age, 30)),
        },
        [() => 1],
      )
      flushSync()
      firstId = first.data[0]?.id
      secondId = second.data[0]?.id
    })

    expect(firstId).toBe(`first`)
    expect(secondId).toBe(`second`)
  })

  let cleanup: (() => void) | null = null

  afterEach(() => {
    cleanup?.()
  })

  it(`keeps data and keyed state aligned after collection cleanup`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `cleanup-alignment-svelte`,
        getKey: (person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
      const query = useLiveQuery(collection)
      flushSync()

      expect(query.data).toHaveLength(3)
      expect(query.state.size).toBe(3)

      void collection.cleanup()
      flushSync()

      expect(query.data).toHaveLength(0)
      expect(query.state.size).toBe(0)
    })
  })

  it(`should work with basic collection and select`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `test-persons`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
      const query = useLiveQuery((q) =>
        q
          .from({ persons: collection })
          .where(({ persons }) => gt(persons.age, 30))
          .select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
            age: persons.age,
          })),
      )

      flushSync()

      expect(query.state.size).toBe(1) // Only John Smith (age 35)
      expect(query.data).toHaveLength(1)

      const johnSmith = query.data[0]
      expect(johnSmith).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })
    })
  })

  it(`throws when an explicit queryKey cannot be stably hashed`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `unhashable-explicit-query-key-svelte`,
        getKey: (person) => person.id,
        initialData: initialPersons,
      }),
    )

    expect(() => {
      cleanup = $effect.root(() => {
        useLiveQuery({
          queryKey: [collection.id, () => `opaque`],
          query: (q) => q.from({ people: collection }),
        })
        flushSync()
      })
    }).toThrow(/queryKey.*function value/)
  })

  it(`should maintain reactivity when destructuring return values with $derived`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `test-persons-destructure`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
      // IMPORTANT: In Svelte 5, destructuring breaks reactivity unless wrapped in $derived
      // This is the correct pattern for destructuring (Issue #414)
      const query = useLiveQuery((q) =>
        q
          .from({ persons: collection })
          .where(({ persons }) => gt(persons.age, 30))
          .select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
            age: persons.age,
          })),
      )

      // Destructure using $derived to maintain reactivity
      const { data, state, isReady, isLoading } = $derived(query)

      flushSync()

      // Initial state checks
      expect(isReady).toBe(true)
      expect(isLoading).toBe(false)
      expect(state.size).toBe(1)
      expect(data).toHaveLength(1)
      expect(data[0]).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })

      // Add a new person that matches the filter
      collection.utils.begin()
      collection.utils.write({
        type: `insert`,
        value: {
          id: `4`,
          name: `Alice Johnson`,
          age: 40,
          email: `alice.johnson@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      flushSync()

      // Verify destructured values are still reactive after collection change
      expect(state.size).toBe(2)
      expect(data).toHaveLength(2)
      expect(data.some((p) => p.id === `4`)).toBe(true)
      expect(data.some((p) => p.id === `3`)).toBe(true)

      // Remove a person
      collection.utils.begin()
      collection.utils.write({
        type: `delete`,
        value: {
          id: `3`,
          name: `John Smith`,
          age: 35,
          email: `john.smith@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      flushSync()

      // Verify destructured values still track changes
      expect(state.size).toBe(1)
      expect(data).toHaveLength(1)
      expect(data[0]).toMatchObject({
        id: `4`,
        name: `Alice Johnson`,
        age: 40,
      })
    })
  })

  it(`should be able to query a collection with live updates`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `test-persons-2`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
      const query = useLiveQuery((q) =>
        q
          .from({ collection })
          .where(({ collection: c }) => gt(c.age, 30))
          .select(({ collection: c }) => ({
            id: c.id,
            name: c.name,
          }))
          .orderBy(({ collection: c }) => c.id, `asc`),
      )

      // Wait for collection to sync
      flushSync()

      expect(query.state.size).toBe(1)
      expect(query.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })

      expect(query.data.length).toBe(1)
      expect(query.data[0]).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })

      // Insert a new person using the proper utils pattern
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

      flushSync()

      expect(query.state.size).toBe(2)
      expect(query.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })
      expect(query.state.get(`4`)).toMatchObject({
        id: `4`,
        name: `Kyle Doe`,
      })

      expect(query.data.length).toBe(2)
      expect(query.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: `3`,
            name: `John Smith`,
          }),
          expect.objectContaining({
            id: `4`,
            name: `Kyle Doe`,
          }),
        ]),
      )

      // Update the person
      collection.utils.begin()
      collection.utils.write({
        type: `update`,
        value: {
          id: `4`,
          name: `Kyle Doe 2`,
          age: 40,
          email: `kyle.doe@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      flushSync()

      expect(query.state.size).toBe(2)
      expect(query.state.get(`4`)).toMatchObject({
        id: `4`,
        name: `Kyle Doe 2`,
      })

      expect(query.data.length).toBe(2)
      expect(query.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: `3`,
            name: `John Smith`,
          }),
          expect.objectContaining({
            id: `4`,
            name: `Kyle Doe 2`,
          }),
        ]),
      )

      // Delete the person
      collection.utils.begin()
      collection.utils.write({
        type: `delete`,
        value: {
          id: `4`,
          name: `Kyle Doe 2`,
          age: 40,
          email: `kyle.doe@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.commit()

      flushSync()

      expect(query.state.size).toBe(1)
      expect(query.state.get(`4`)).toBeUndefined()

      expect(query.data.length).toBe(1)
      expect(query.data[0]).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })
    })
  })

  it(`should join collections and return combined results with live updates`, () => {
    // Create person collection
    const personCollection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `person-collection-test`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
      // Create issue collection
      const issueCollection = createCollection(
        mockSyncCollectionOptions<Issue>({
          id: `issue-collection-test`,
          getKey: (issue: Issue) => issue.id,
          initialData: initialIssues,
        }),
      )

      const query = useLiveQuery((q) =>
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

      // Wait for collections to sync
      flushSync()

      // Verify that we have the expected joined results
      expect(query.state.size).toBe(3)

      expect(query.state.get(`["1","1"]`)).toMatchObject({
        id: `1`,
        name: `John Doe`,
        title: `Issue 1`,
      })

      expect(query.state.get(`["2","2"]`)).toMatchObject({
        id: `2`,
        name: `Jane Doe`,
        title: `Issue 2`,
      })

      expect(query.state.get(`["3","1"]`)).toMatchObject({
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

      flushSync()

      expect(query.state.size).toBe(4)
      expect(query.state.get(`["4","2"]`)).toMatchObject({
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

      flushSync()

      // The updated title should be reflected in the joined results
      expect(query.state.get(`["2","2"]`)).toMatchObject({
        id: `2`,
        name: `Jane Doe`,
        title: `Updated Issue 2`,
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

      flushSync()

      // After deletion, issue 3 should no longer have a joined result
      expect(query.state.get(`["3","1"]`)).toBeUndefined()
      expect(query.state.size).toBe(3)
    })
  })

  it(`should recompile query when parameters change and change results`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `params-change-test`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
      let minAge = $state(30)

      const query = useLiveQuery(
        (q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => gt(c.age, minAge))
            .select(({ collection: c }) => ({
              id: c.id,
              name: c.name,
              age: c.age,
            })),
        [() => minAge],
      )

      // Wait for collection to sync
      flushSync()

      // Initially should return only people older than 30
      expect(query.state.size).toBe(1)
      expect(query.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })

      // Change the parameter to include more people
      minAge = 20

      flushSync()

      // Now should return all people as they're all older than 20
      expect(query.state.size).toBe(3)
      expect(query.state.get(`1`)).toMatchObject({
        id: `1`,
        name: `John Doe`,
        age: 30,
      })
      expect(query.state.get(`2`)).toMatchObject({
        id: `2`,
        name: `Jane Doe`,
        age: 25,
      })
      expect(query.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })

      // Change to exclude everyone
      minAge = 50

      flushSync()

      // Should now be empty
      expect(query.state.size).toBe(0)
    })
  })

  it(`should be able to query a result collection with live updates`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `optimistic-changes-test`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
      // Initial query
      const query = useLiveQuery((q) =>
        q
          .from({ collection })
          .where(({ collection: c }) => gt(c.age, 30))
          .select(({ collection: c }) => ({
            id: c.id,
            name: c.name,
            team: c.team,
          }))
          .orderBy(({ collection: c }) => c.id, `asc`),
      )

      // Wait for collection to sync
      flushSync()

      // Grouped query derived from initial query
      const groupedQuery = useLiveQuery((q) =>
        q
          .from({ queryResult: query.collection })
          .groupBy(({ queryResult }) => queryResult.team)
          .select(({ queryResult }) => ({
            team: queryResult.team,
            count: count(queryResult.id),
          })),
      )

      // Wait for grouped query to sync
      flushSync()

      // Verify initial grouped results
      expect(groupedQuery.state.size).toBe(1)
      const teamResult = Array.from(groupedQuery.state.values())[0]
      expect(teamResult).toMatchObject({
        team: `team1`,
        count: 1,
      })

      // Insert two new users in different teams
      collection.utils.begin()
      collection.utils.write({
        type: `insert`,
        value: {
          id: `5`,
          name: `Sarah Jones`,
          age: 32,
          email: `sarah.jones@example.com`,
          isActive: true,
          team: `team1`,
        },
      })
      collection.utils.write({
        type: `insert`,
        value: {
          id: `6`,
          name: `Mike Wilson`,
          age: 38,
          email: `mike.wilson@example.com`,
          isActive: true,
          team: `team2`,
        },
      })
      collection.utils.commit()

      flushSync()

      // Verify the grouped results include the new team members
      expect(groupedQuery.state.size).toBe(2)

      const groupedResults = Array.from(groupedQuery.state.values())
      const team1Result = groupedResults.find((r) => r.team === `team1`)
      const team2Result = groupedResults.find((r) => r.team === `team2`)

      expect(team1Result).toMatchObject({
        team: `team1`,
        count: 2, // John Smith + Sarah Jones
      })
      expect(team2Result).toMatchObject({
        team: `team2`,
        count: 1, // Mike Wilson
      })
    })
  })

  it(`optimistic state is dropped after commit`, () => {
    // Create person collection
    const personCollection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `person-collection-test-bug`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    // Create issue collection
    const issueCollection = createCollection(
      mockSyncCollectionOptions<Issue>({
        id: `issue-collection-test-bug`,
        getKey: (issue: Issue) => issue.id,
        initialData: initialIssues,
      }),
    )

    cleanup = $effect.root(() => {
      // Render the hook with a query that joins persons and issues
      const queryResult = useLiveQuery((q) =>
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

      // Wait for collections to sync and verify initial state
      flushSync()

      expect(queryResult.state.size).toBe(3)

      // Insert a new issue directly to test the query updates
      issueCollection.utils.begin()
      issueCollection.utils.write({
        type: `insert`,
        value: {
          id: `4`,
          title: `New Issue`,
          description: `New Issue Description`,
          userId: `1`,
        },
      })
      issueCollection.utils.commit()

      flushSync()

      // Verify the new issue is reflected in the query
      expect(queryResult.state.size).toBe(4)
      expect(queryResult.state.get(`["4","1"]`)).toMatchObject({
        id: `4`,
        name: `John Doe`,
        title: `New Issue`,
      })
    })
  })

  it(`should accept pre-created live query collection`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `pre-created-collection-test-vue`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    cleanup = $effect.root(() => {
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

      const queryResult = useLiveQuery(liveQueryCollection)

      // Wait for collection to sync and state to update
      flushSync()

      expect(queryResult.state.size).toBe(1) // Only John Smith (age 35)
      expect(queryResult.data).toHaveLength(1)

      const johnSmith = queryResult.data[0]
      expect(johnSmith).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })

      // Verify that the returned collection is the same instance
      expect(queryResult.collection).toBe(liveQueryCollection)
    })
  })

  it(`should switch to a different pre-created live query collection when reactive ref changes`, () => {
    const collection1 = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `collection-1-vue`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    const collection2 = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `collection-2-vue`,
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

    cleanup = $effect.root(() => {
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

      // Use a reactive state that can change - this is the proper Svelte pattern
      let currentCollection = $state(liveQueryCollection1)
      const queryResult = useLiveQuery(() => currentCollection)

      // Wait for first collection to sync
      flushSync()

      expect(queryResult.state.size).toBe(1) // Only John Smith from collection1
      expect(queryResult.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })
      expect(queryResult.collection.id).toBe(liveQueryCollection1.id)

      // Switch to the second collection by updating the reactive state
      currentCollection = liveQueryCollection2

      // Wait for the reactive change to propagate
      flushSync()

      expect(queryResult.state.size).toBe(2) // Alice and Bob from collection2
      expect(queryResult.state.get(`4`)).toMatchObject({
        id: `4`,
        name: `Alice Cooper`,
      })
      expect(queryResult.state.get(`5`)).toMatchObject({
        id: `5`,
        name: `Bob Dylan`,
      })
      expect(queryResult.collection.id).toBe(liveQueryCollection2.id)

      // Verify we no longer have data from the first collection
      expect(queryResult.state.get(`3`)).toBeUndefined()
    })
  })

  describe(`isReady property`, () => {
    it(`should be false initially and true after collection is ready`, () => {
      let beginFn: (() => void) | undefined
      let commitFn: (() => void) | undefined
      let markReadyFn: (() => void) | undefined

      // Create a collection that doesn't start sync immediately
      const collection = createCollection<Person>({
        id: `is-ready-test`,
        getKey: (person: Person) => person.id,
        startSync: false, // Don't start sync immediately
        sync: {
          sync: ({ begin, commit, markReady }) => {
            beginFn = begin
            commitFn = commit
            markReadyFn = markReady
            // Don't call begin/commit immediately
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const queryResult = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )

        // Initially isReady should be false (collection is in idle state)
        expect(queryResult.isReady).toBe(false)

        // Start sync manually
        collection.preload()

        // Trigger the first commit to make collection ready
        if (beginFn && commitFn && markReadyFn) {
          beginFn()
          commitFn()
          markReadyFn()
        }

        // Insert data
        collection.insert({
          id: `1`,
          name: `John Doe`,
          age: 35,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        })

        // Wait for the collection to be ready
        flushSync()
        expect(queryResult.isReady).toBe(true)
      })
    })

    it(`should be true for pre-created collections that are already syncing`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `pre-created-is-ready-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        // Create a live query collection that's already syncing
        const liveQueryCollection = createLiveQueryCollection({
          query: (q) =>
            q
              .from({ persons: collection })
              .where(({ persons }) => gt(persons.age, 30))
              .select(({ persons }) => ({
                id: persons.id,
                name: persons.name,
              })),
          startSync: true,
        })

        flushSync()
        const queryResult = useLiveQuery(liveQueryCollection)
        expect(queryResult.isReady).toBe(true)
      })
    })

    it(`should be false for pre-created collections that are not syncing`, () => {
      const collection = createCollection<Person>({
        id: `not-syncing-is-ready-test`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: () => {
            // Don't sync immediately
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        // Create a live query collection that's NOT syncing
        const liveQueryCollection = createLiveQueryCollection({
          query: (q) =>
            q
              .from({ persons: collection })
              .where(({ persons }) => gt(persons.age, 30))
              .select(({ persons }) => ({
                id: persons.id,
                name: persons.name,
              })),
          startSync: false, // Not syncing
        })

        const queryResult = useLiveQuery(liveQueryCollection)
        expect(queryResult.isReady).toBe(false)
      })
    })

    it(`should update isReady when collection status changes`, () => {
      let beginFn: (() => void) | undefined
      let commitFn: (() => void) | undefined
      let markReadyFn: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `status-change-is-ready-test`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, commit, markReady }) => {
            beginFn = begin
            commitFn = commit
            markReadyFn = markReady
            // Don't sync immediately
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )

        expect(query.isReady).toBe(false)
        collection.preload()
        if (beginFn && commitFn && markReadyFn) {
          beginFn()
          commitFn()
          markReadyFn()
        }
        collection.insert({
          id: `1`,
          name: `John Doe`,
          age: 35,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        })
        flushSync()
        expect(query.isReady).toBe(true)
      })
    })

    it(`should update isLoading when collection status changes`, () => {
      let beginFn: (() => void) | undefined
      let commitFn: (() => void) | undefined
      let markReadyFn: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `status-change-is-loading-test`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, commit, markReady }) => {
            beginFn = begin
            commitFn = commit
            markReadyFn = markReady
            // Don't sync immediately
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )

        // Initially should be true
        expect(query.isLoading).toBe(true)

        // Start sync manually
        collection.preload()

        // Trigger the first commit to make collection ready
        if (beginFn && commitFn && markReadyFn) {
          beginFn()
          commitFn()
          markReadyFn()
        }

        // Insert data
        collection.insert({
          id: `1`,
          name: `John Doe`,
          age: 35,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        })

        flushSync()

        expect(query.isLoading).toBe(false)
        expect(query.isReady).toBe(true)

        // Wait for collection to become ready
        flushSync()
        expect(query.isLoading).toBe(false)
        expect(query.status).toBe(`ready`)
      })
    })

    it(`should maintain isReady state during live updates`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `live-updates-is-ready-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        const queryResult = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )

        flushSync()
        const initialIsReady = queryResult.isReady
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
        flushSync()
        expect(queryResult.isReady).toBe(true)
        expect(queryResult.isReady).toBe(initialIsReady)
      })
    })

    it(`should handle isReady with complex queries including joins`, () => {
      let personBeginFn: (() => void) | undefined
      let personCommitFn: (() => void) | undefined
      let personMarkReadyFn: (() => void) | undefined
      let issueBeginFn: (() => void) | undefined
      let issueCommitFn: (() => void) | undefined
      let issueMarkReadyFn: (() => void) | undefined

      const personCollection = createCollection<Person>({
        id: `join-is-ready-persons`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, commit, markReady }) => {
            personBeginFn = begin
            personCommitFn = commit
            personMarkReadyFn = markReady
            // Don't sync immediately
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const issueCollection = createCollection<Issue>({
          id: `join-is-ready-issues`,
          getKey: (issue: Issue) => issue.id,
          startSync: false,
          sync: {
            sync: ({ begin, commit, markReady }) => {
              issueBeginFn = begin
              issueCommitFn = commit
              issueMarkReadyFn = markReady
              // Don't sync immediately
            },
          },
          onInsert: () => Promise.resolve(),
          onUpdate: () => Promise.resolve(),
          onDelete: () => Promise.resolve(),
        })

        const query = useLiveQuery((q) =>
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

        expect(query.isReady).toBe(false)
        personCollection.preload()
        issueCollection.preload()
        if (personBeginFn && personCommitFn && personMarkReadyFn) {
          personBeginFn()
          personCommitFn()
          personMarkReadyFn()
        }
        if (issueBeginFn && issueCommitFn && issueMarkReadyFn) {
          issueBeginFn()
          issueCommitFn()
          issueMarkReadyFn()
        }
        personCollection.insert({
          id: `1`,
          name: `John Doe`,
          age: 30,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        })
        issueCollection.insert({
          id: `1`,
          title: `Issue 1`,
          description: `Issue 1 description`,
          userId: `1`,
        })
        flushSync()
        expect(query.isReady).toBe(true)
      })
    })

    it(`should handle isReady with parameterized queries`, () => {
      let beginFn: (() => void) | undefined
      let commitFn: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `params-is-ready-test`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, commit, markReady }) => {
            beginFn = begin
            commitFn = () => {
              commit()
              markReady()
            }
            // Don't sync immediately
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        let minAge = $state(30)
        const query = useLiveQuery(
          (q) =>
            q
              .from({ collection })
              .where(({ collection: c }) => gt(c.age, minAge))
              .select(({ collection: c }) => ({
                id: c.id,
                name: c.name,
              })),
          [() => minAge],
        )

        expect(query.isReady).toBe(false)
        collection.preload()
        if (beginFn && commitFn) {
          beginFn()
          commitFn()
        }
        collection.insert({
          id: `1`,
          name: `John Doe`,
          age: 35,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        })
        collection.insert({
          id: `2`,
          name: `Jane Doe`,
          age: 25,
          email: `jane.doe@example.com`,
          isActive: true,
          team: `team2`,
        })
        flushSync()
        expect(query.isReady).toBe(true)
        minAge = 25
        flushSync()
        expect(query.isReady).toBe(true)
      })
    })

    it(`should handle status transitions correctly with onFirstReady`, () => {
      // This test verifies that the onFirstReady callback properly updates status
      let beginFn: (() => void) | undefined
      let commitFn: (() => void) | undefined
      let markReadyFn: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `onfirstready-test`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, commit, markReady }) => {
            beginFn = begin
            commitFn = commit
            markReadyFn = markReady
            // Don't sync immediately
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => gt(c.age, 30))
            .select(({ collection: c }) => ({
              id: c.id,
              name: c.name,
            })),
        )

        // Initially should be loading
        expect(query.isLoading).toBe(true)
        expect(query.isReady).toBe(false)

        // Start sync manually
        collection.preload()

        // Trigger the first commit to make collection ready
        if (beginFn && commitFn && markReadyFn) {
          beginFn()
          commitFn()
          markReadyFn()
        }

        // Insert data
        collection.insert({
          id: `1`,
          name: `John Doe`,
          age: 35,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        })

        // Wait for the status to transition correctly
        flushSync()
        expect(query.isLoading).toBe(false)
        expect(query.isReady).toBe(true)
        expect(query.status).toBe(`ready`)
      })
    })

    it(`should reactively trigger effects when status changes`, () => {
      let beginFn: (() => void) | undefined
      let commitFn: (() => void) | undefined
      let markReadyFn: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `reactive-status-test`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, commit, markReady }) => {
            beginFn = begin
            commitFn = commit
            markReadyFn = markReady
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => gt(c.age, 30))
            .select(({ collection: c }) => ({
              id: c.id,
              name: c.name,
            })),
        )

        let readyEffectCount = 0
        let loadingEffectCount = 0
        let lastReadyValue: boolean | undefined
        let lastLoadingValue: boolean | undefined

        // This effect should re-run whenever query.isReady changes
        $effect(() => {
          readyEffectCount++
          lastReadyValue = query.isReady
        })

        // This effect should re-run whenever query.isLoading changes
        $effect(() => {
          loadingEffectCount++
          lastLoadingValue = query.isLoading
        })

        flushSync()

        // Initial execution
        expect(readyEffectCount).toBe(1)
        expect(loadingEffectCount).toBe(1)
        expect(lastReadyValue).toBe(false)
        expect(lastLoadingValue).toBe(true)

        // Start sync and mark ready
        collection.preload()
        if (beginFn && commitFn && markReadyFn) {
          beginFn()
          commitFn()
          markReadyFn()
        }

        // Insert data
        collection.insert({
          id: `1`,
          name: `John Doe`,
          age: 35,
          email: `john.doe@example.com`,
          isActive: true,
          team: `team1`,
        })

        flushSync()

        // Effects should have re-executed due to reactive status change
        expect(readyEffectCount).toBeGreaterThan(1)
        expect(loadingEffectCount).toBeGreaterThan(1)
        expect(lastReadyValue).toBe(true)
        expect(lastLoadingValue).toBe(false)
      })
    })
  })

  it(`should accept config object with pre-built QueryBuilder instance`, async () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `config-querybuilder-test-vue`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    const { Query } = await import(`@tanstack/db`)

    cleanup = $effect.root(() => {
      // Create a pre-built QueryBuilder instance
      const queryBuilder = new Query()
        .from({ persons: collection })
        .where(({ persons }) => gt(persons.age, 30))
        .select(({ persons }) => ({
          id: persons.id,
          name: persons.name,
          age: persons.age,
        }))

      const queryResult = useLiveQuery({
        query: queryBuilder,
      })

      // Wait for collection to sync and state to update
      flushSync()

      expect(queryResult.state.size).toBe(1) // Only John Smith (age 35)
      expect(queryResult.data).toHaveLength(1)

      const johnSmith = queryResult.data[0]
      expect(johnSmith).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })
    })
  })

  describe(`eager execution during sync`, () => {
    it(`should show state while isLoading is true during sync`, () => {
      let syncBegin: (() => void) | undefined
      let syncWrite: ((op: any) => void) | undefined
      let syncCommit: (() => void) | undefined
      let syncMarkReady: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `eager-execution-test-svelte`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            syncBegin = begin
            syncWrite = write
            syncCommit = commit
            syncMarkReady = markReady
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )

        // Initially isLoading should be true
        expect(query.isLoading).toBe(true)
        expect(query.state.size).toBe(0)
        expect(query.data).toEqual([])

        // Start sync manually
        collection.preload()

        // Still loading
        expect(query.isLoading).toBe(true)

        // Add first batch of data (but don't mark ready yet)
        syncBegin!()
        syncWrite!({
          type: `insert`,
          value: {
            id: `1`,
            name: `John Smith`,
            age: 35,
            email: `john.smith@example.com`,
            isActive: true,
            team: `team1`,
          },
        })
        syncCommit!()

        flushSync()

        // Data should be visible even though still loading
        expect(query.state.size).toBe(1)
        expect(query.isLoading).toBe(true) // Still loading
        expect(query.data).toHaveLength(1)
        expect(query.data[0]).toMatchObject({
          id: `1`,
          name: `John Smith`,
        })

        // Add second batch of data
        syncBegin!()
        syncWrite!({
          type: `insert`,
          value: {
            id: `2`,
            name: `Jane Doe`,
            age: 32,
            email: `jane.doe@example.com`,
            isActive: true,
            team: `team2`,
          },
        })
        syncCommit!()

        flushSync()

        // More data should be visible
        expect(query.state.size).toBe(2)
        expect(query.isLoading).toBe(true) // Still loading
        expect(query.data).toHaveLength(2)

        // Now mark as ready
        syncMarkReady!()

        flushSync()

        // Should now be ready
        expect(query.isLoading).toBe(false)
        expect(query.state.size).toBe(2)
        expect(query.data).toHaveLength(2)
      })
    })

    it(`should show filtered results during sync with isLoading true`, () => {
      let syncBegin: (() => void) | undefined
      let syncWrite: ((op: any) => void) | undefined
      let syncCommit: (() => void) | undefined
      let syncMarkReady: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `eager-filter-test-svelte`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            syncBegin = begin
            syncWrite = write
            syncCommit = commit
            syncMarkReady = markReady
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => eq(persons.team, `team1`))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
              team: persons.team,
            })),
        )

        // Start sync
        collection.preload()

        expect(query.isLoading).toBe(true)

        // Add items from different teams
        syncBegin!()
        syncWrite!({
          type: `insert`,
          value: {
            id: `1`,
            name: `Alice`,
            age: 30,
            email: `alice@example.com`,
            isActive: true,
            team: `team1`,
          },
        })
        syncWrite!({
          type: `insert`,
          value: {
            id: `2`,
            name: `Bob`,
            age: 25,
            email: `bob@example.com`,
            isActive: true,
            team: `team2`,
          },
        })
        syncWrite!({
          type: `insert`,
          value: {
            id: `3`,
            name: `Charlie`,
            age: 35,
            email: `charlie@example.com`,
            isActive: true,
            team: `team1`,
          },
        })
        syncCommit!()

        flushSync()

        // Should only show team1 members, even while loading
        expect(query.state.size).toBe(2)
        expect(query.isLoading).toBe(true)
        expect(query.data).toHaveLength(2)
        expect(query.data.every((p) => p.team === `team1`)).toBe(true)

        // Mark ready
        syncMarkReady!()

        flushSync()

        expect(query.isLoading).toBe(false)
        expect(query.state.size).toBe(2)
      })
    })

    it(`should show join results during sync with isLoading true`, () => {
      let userSyncBegin: (() => void) | undefined
      let userSyncWrite: ((op: any) => void) | undefined
      let userSyncCommit: (() => void) | undefined
      let userSyncMarkReady: (() => void) | undefined

      let issueSyncBegin: (() => void) | undefined
      let issueSyncWrite: ((op: any) => void) | undefined
      let issueSyncCommit: (() => void) | undefined
      let issueSyncMarkReady: (() => void) | undefined

      const personCollection = createCollection<Person>({
        id: `eager-join-persons-svelte`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            userSyncBegin = begin
            userSyncWrite = write
            userSyncCommit = commit
            userSyncMarkReady = markReady
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      const issueCollection = createCollection<Issue>({
        id: `eager-join-issues-svelte`,
        getKey: (issue: Issue) => issue.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            issueSyncBegin = begin
            issueSyncWrite = write
            issueSyncCommit = commit
            issueSyncMarkReady = markReady
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ issues: issueCollection })
            .join({ persons: personCollection }, ({ issues, persons }) =>
              eq(issues.userId, persons.id),
            )
            .select(({ issues, persons }) => ({
              id: issues.id,
              title: issues.title,
              userName: persons.name,
            })),
        )

        // Start sync for both
        personCollection.preload()
        issueCollection.preload()

        expect(query.isLoading).toBe(true)

        // Add a person first
        userSyncBegin!()
        userSyncWrite!({
          type: `insert`,
          value: {
            id: `1`,
            name: `John Doe`,
            age: 30,
            email: `john@example.com`,
            isActive: true,
            team: `team1`,
          },
        })
        userSyncCommit!()

        flushSync()

        expect(query.isLoading).toBe(true)
        expect(query.state.size).toBe(0) // No joins yet

        // Add an issue for that person
        issueSyncBegin!()
        issueSyncWrite!({
          type: `insert`,
          value: {
            id: `1`,
            title: `First Issue`,
            description: `Description`,
            userId: `1`,
          },
        })
        issueSyncCommit!()

        flushSync()

        // Should see join result even while loading
        expect(query.state.size).toBe(1)
        expect(query.isLoading).toBe(true)
        expect(query.data).toHaveLength(1)
        expect(query.data[0]).toMatchObject({
          id: `1`,
          title: `First Issue`,
          userName: `John Doe`,
        })

        // Mark both as ready
        userSyncMarkReady!()
        issueSyncMarkReady!()

        flushSync()

        expect(query.isLoading).toBe(false)
        expect(query.state.size).toBe(1)
      })
    })

    it(`should update isReady when source collection is marked ready with no data`, () => {
      let syncMarkReady: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `ready-no-data-test-svelte`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ markReady }) => {
            syncMarkReady = markReady
            // Don't call begin/commit - just provide markReady
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )

        // Initially isLoading should be true
        expect(query.isLoading).toBe(true)
        expect(query.isReady).toBe(false)
        expect(query.state.size).toBe(0)
        expect(query.data).toEqual([])

        // Start sync manually
        collection.preload()

        // Still loading
        expect(query.isLoading).toBe(true)
        expect(query.isReady).toBe(false)

        // Mark ready without any data commits
        syncMarkReady!()

        flushSync()

        // Should now be ready, even with no data
        expect(query.isReady).toBe(true)
        expect(query.isLoading).toBe(false)
        expect(query.state.size).toBe(0) // Still no data
        expect(query.data).toEqual([]) // Empty array
        expect(query.status).toBe(`ready`)
      })
    })
  })

  describe(`findOne() - single result queries`, () => {
    it(`should return a single row when using findOne() with query function`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-1`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => eq(c.id, `3`))
            .findOne(),
        )

        flushSync()

        // State should still contain the item as a Map entry
        expect(query.state.size).toBe(1)
        expect(query.state.get(`3`)).toMatchObject({
          id: `3`,
          name: `John Smith`,
        })

        // Data should be a single object, not an array
        expect(query.data).toMatchObject({
          id: `3`,
          name: `John Smith`,
        })
        expect(Array.isArray(query.data)).toBe(false)
      })
    })

    it(`should return a single row when using findOne() with config object`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-2`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        const query = useLiveQuery({
          query: (q) =>
            q
              .from({ collection })
              .where(({ collection: c }) => eq(c.id, `3`))
              .findOne(),
        })

        flushSync()

        expect(query.state.size).toBe(1)
        expect(query.data).toMatchObject({
          id: `3`,
          name: `John Smith`,
        })
        expect(Array.isArray(query.data)).toBe(false)
      })
    })

    it(`should return a single row with pre-created collection using findOne()`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-3`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        const liveQueryCollection = createLiveQueryCollection({
          query: (q) =>
            q
              .from({ collection })
              .where(({ collection: c }) => eq(c.id, `3`))
              .findOne(),
        })

        const query = useLiveQuery(liveQueryCollection)

        flushSync()

        expect(query.state.size).toBe(1)
        expect(query.data).toMatchObject({
          id: `3`,
          name: `John Smith`,
        })
        expect(Array.isArray(query.data)).toBe(false)
      })
    })

    it(`should return undefined when findOne() matches no rows`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-empty`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => eq(c.id, `999`)) // Non-existent ID
            .findOne(),
        )

        flushSync()

        expect(query.state.size).toBe(0)
        expect(query.data).toBeUndefined()
      })
    })

    it(`should reactively update single result when data changes`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-reactive`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => eq(c.id, `3`))
            .findOne(),
        )

        flushSync()

        expect(query.data).toMatchObject({
          id: `3`,
          name: `John Smith`,
        })

        // Update the person
        collection.utils.begin()
        collection.utils.write({
          type: `update`,
          value: {
            id: `3`,
            name: `John Smith Updated`,
            age: 36,
            email: `john.smith@example.com`,
            isActive: true,
            team: `team1`,
          },
        })
        collection.utils.commit()

        flushSync()

        expect(query.data).toMatchObject({
          id: `3`,
          name: `John Smith Updated`,
          age: 36,
        })
        expect(Array.isArray(query.data)).toBe(false)
      })
    })

    it(`should transition from single result to undefined when item is deleted`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-delete`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => eq(c.id, `3`))
            .findOne(),
        )

        flushSync()

        expect(query.data).toMatchObject({
          id: `3`,
          name: `John Smith`,
        })

        // Delete the person
        collection.utils.begin()
        collection.utils.write({
          type: `delete`,
          value: {
            id: `3`,
            name: `John Smith`,
            age: 35,
            email: `john.smith@example.com`,
            isActive: true,
            team: `team1`,
          },
        })
        collection.utils.commit()

        flushSync()

        expect(query.data).toBeUndefined()
        expect(query.state.size).toBe(0)
      })
    })

    /**
     * Driver: public `useLiveQuery` with Svelte state. Each `flushSync` is the
     * observation cut after disabled, enabled, and disabled-again updates. This
     * test observes conditional `findOne` data and status; shared conformance
     * owns array-query Collection/state behavior.
     */
    it(`keeps conditional findOne data empty while disabled`, () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `disabled-find-one-svelte`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      cleanup = $effect.root(() => {
        let enabled = $state(false)
        const query = useLiveQuery(
          (q) =>
            enabled
              ? q
                  .from({ collection })
                  .where(({ collection: person }) => eq(person.id, `3`))
                  .findOne()
              : null,
          [() => enabled],
        )

        flushSync()
        expect(query.status).toBe(`disabled`)
        expect(query.data).toEqual([])

        enabled = true
        flushSync()
        expect(query.data).toMatchObject({ id: `3` })

        enabled = false
        flushSync()
        expect(query.status).toBe(`disabled`)
        expect(query.data).toEqual([])
      })
    })
  })

  describe(`raw unproxied data identity and cloning (#2490)`, () => {
    type RichRecord = {
      id: string
      profile: { role: string }
      tags: Array<string>
    }

    it(`keeps ordered rows and nested fields unproxied while tracking insert, update, and delete reactively`, () => {
      const initialRecords: Array<RichRecord> = [
        { id: `1`, profile: { role: `admin` }, tags: [`a`, `b`] },
        { id: `2`, profile: { role: `editor` }, tags: [`c`] },
      ]

      const collection = createCollection(
        mockSyncCollectionOptions<RichRecord>({
          id: `raw-identity-array-svelte`,
          getKey: (row: RichRecord) => row.id,
          initialData: initialRecords,
        }),
      )

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q.from({ item: collection }).orderBy(({ item }) => item.id, `asc`),
        )
        const derivedIds = $derived(query.data.map((row) => row.id))
        const observedIds: Array<Array<string>> = []
        $effect(() => {
          observedIds.push([...derivedIds])
        })

        flushSync()

        expect(types.isProxy(query.data)).toBe(false)
        expect(query.data).toHaveLength(2)
        for (const row of query.data) {
          expect(types.isProxy(row)).toBe(false)
          expect(types.isProxy(row.profile)).toBe(false)
          expect(types.isProxy(row.tags)).toBe(false)
          expect(Object.is(row, query.state.get(row.id))).toBe(true)
        }
        expect(structuredClone(query.data)).toStrictEqual(query.data)
        expect(structuredClone(query.data)).toMatchObject(initialRecords)
        expect(observedIds.at(-1)).toEqual([`1`, `2`])

        // Insert
        const inserted: RichRecord = {
          id: `3`,
          profile: { role: `viewer` },
          tags: [`d`],
        }
        collection.utils.begin()
        collection.utils.write({ type: `insert`, value: inserted })
        collection.utils.commit()
        flushSync()

        expect(types.isProxy(query.data)).toBe(false)
        expect(observedIds.at(-1)).toEqual([`1`, `2`, `3`])
        expect(Object.is(query.data[2], query.state.get(`3`))).toBe(true)
        expect(types.isProxy(query.data[2]?.profile)).toBe(false)
        expect(structuredClone(query.data)).toHaveLength(3)

        // Update
        const updated: RichRecord = {
          id: `2`,
          profile: { role: `owner` },
          tags: [`c`, `updated`],
        }
        collection.utils.begin()
        collection.utils.write({ type: `update`, value: updated })
        collection.utils.commit()
        flushSync()

        expect(types.isProxy(query.data)).toBe(false)
        expect(types.isProxy(query.data[1])).toBe(false)
        expect(types.isProxy(query.data[1]?.profile)).toBe(false)
        expect(query.data[1]?.profile.role).toBe(`owner`)
        expect(Object.is(query.data[1], query.state.get(`2`))).toBe(true)
        expect(structuredClone(query.data)[1]?.profile.role).toBe(`owner`)

        // Delete
        collection.utils.begin()
        collection.utils.write({ type: `delete`, value: updated })
        collection.utils.commit()
        flushSync()

        expect(types.isProxy(query.data)).toBe(false)
        expect(observedIds.at(-1)).toEqual([`1`, `3`])
        expect(structuredClone(query.data).map((row) => row.id)).toEqual([
          `1`,
          `3`,
        ])
      })
    })

    it(`keeps findOne() data unproxied and cloneable across updates and deletion`, () => {
      const initialRecords: Array<RichRecord> = [
        { id: `1`, profile: { role: `admin` }, tags: [`a`] },
      ]

      const collection = createCollection(
        mockSyncCollectionOptions<RichRecord>({
          id: `raw-identity-single-svelte`,
          getKey: (row: RichRecord) => row.id,
          initialData: initialRecords,
        }),
      )

      cleanup = $effect.root(() => {
        const query = useLiveQuery((q) =>
          q
            .from({ item: collection })
            .where(({ item }) => eq(item.id, `1`))
            .findOne(),
        )
        const role = $derived(query.data?.profile.role)

        flushSync()

        expect(types.isProxy(query.data)).toBe(false)
        expect(types.isProxy(query.data?.profile)).toBe(false)
        expect(Object.is(query.data, query.state.get(`1`))).toBe(true)
        expect(role).toBe(`admin`)
        expect(structuredClone(query.data)).toStrictEqual(query.data)
        expect(structuredClone(query.data)).toMatchObject({
          id: `1`,
          profile: { role: `admin` },
          tags: [`a`],
        })

        const updated: RichRecord = {
          id: `1`,
          profile: { role: `staff` },
          tags: [`a`, `b`],
        }
        collection.utils.begin()
        collection.utils.write({ type: `update`, value: updated })
        collection.utils.commit()
        flushSync()

        expect(types.isProxy(query.data)).toBe(false)
        expect(types.isProxy(query.data?.profile)).toBe(false)
        expect(role).toBe(`staff`)
        expect(Object.is(query.data, query.state.get(`1`))).toBe(true)
        expect(structuredClone(query.data)).toStrictEqual(query.data)
        expect(structuredClone(query.data)).toMatchObject(updated)

        collection.utils.begin()
        collection.utils.write({ type: `delete`, value: updated })
        collection.utils.commit()
        flushSync()

        expect(query.data).toBeUndefined()
        expect(role).toBeUndefined()
      })
    })
  })
})
