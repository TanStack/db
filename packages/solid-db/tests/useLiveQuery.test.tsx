import { describe, expect, it, vi } from 'vitest'
import { render, renderHook, waitFor } from '@solidjs/testing-library'
import {
  Query,
  count,
  createCollection,
  createLiveQueryCollection,
  createOptimisticAction,
  eq,
  gt,
  include,
  toArray,
} from '@tanstack/db'
import {
  For,
  Loading,
  createEffect,
  createRoot,
  createSignal,
  flush,
  isPending,
  untrack,
} from 'solid-js'
import { useLiveQuery } from '../src/useLiveQuery'
import {
  mockSyncCollectionOptions,
  mockSyncCollectionOptionsNoInitialState,
} from '../../db/tests/utils'
import type { Accessor } from 'solid-js'
import type { Collection } from '@tanstack/db'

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

async function settle() {
  await new Promise((done) => setTimeout(done, 10))
}

describe(`Query Collections`, () => {
  it(`clears data immediately when switching to an already-ready empty collection`, async () => {
    return createRoot(async (dispose) => {
      const populated = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `solid-populated-switch`,
          getKey: (person) => person.id,
          initialData: initialPersons,
        }),
      )
      const empty = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `solid-empty-switch`,
          getKey: (person) => person.id,
          initialData: [],
        }),
      )
      populated.startSyncImmediate()
      empty.startSyncImmediate()

      const [current, setCurrent] = createSignal(populated)
      const result = useLiveQuery(current)
      await waitFor(() => expect(result()).toHaveLength(3))

      setCurrent(empty)
      flush()

      expect(result()).toHaveLength(0)
      expect(result.state.size).toBe(0)
      dispose()
    })
  })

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

  it(`should be able to query a collection with live updates`, async () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `test-persons-2`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    const rendered = renderHook(() => {
      return useLiveQuery((q) =>
        q
          .from({ collection })
          .where(({ collection: c }) => gt(c.age, 30))
          .select(({ collection: c }) => ({
            id: c.id,
            name: c.name,
          }))
          .orderBy(({ collection: c }) => c.id, `asc`),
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

    expect(rendered.result().length).toBe(1)
    expect(rendered.result()[0]).toMatchObject({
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

    await waitFor(() => {
      expect(rendered.result.state.size).toBe(2)
    })
    expect(rendered.result.state.get(`3`)).toMatchObject({
      id: `3`,
      name: `John Smith`,
    })
    expect(rendered.result.state.get(`4`)).toMatchObject({
      id: `4`,
      name: `Kyle Doe`,
    })

    expect(rendered.result().length).toBe(2)
    expect(rendered.result()).toEqual(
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

    // A publication reaches a reader one microtask after its commit, so the
    // changed value is what the wait is on; the size did not change.
    await waitFor(() => {
      expect(rendered.result.state.get(`4`)).toMatchObject({
        id: `4`,
        name: `Kyle Doe 2`,
      })
    })

    expect(rendered.result().length).toBe(2)
    expect(rendered.result()).toEqual(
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

    await waitFor(() => {
      expect(rendered.result.state.size).toBe(1)
    })
    expect(rendered.result.state.get(`4`)).toBeUndefined()

    expect(rendered.result().length).toBe(1)
    expect(rendered.result()[0]).toMatchObject({
      id: `3`,
      name: `John Smith`,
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

  it(`should recompile query when parameters change and change results`, async () => {
    return createRoot(async (dispose) => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `params-change-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const [minAge, setMinAge] = createSignal(30)
      const rendered = renderHook(
        (props: { minAge: Accessor<number> }) => {
          return useLiveQuery((q) =>
            q
              .from({ collection })
              .where(({ collection: c }) => gt(c.age, props.minAge()))
              .select(({ collection: c }) => ({
                id: c.id,
                name: c.name,
                age: c.age,
              })),
          )
        },
        { initialProps: [{ minAge: minAge }] },
      )

      // Wait for collection to sync
      await settle()

      // Initially should return only people older than 30
      expect(rendered.result.state.size).toBe(1)
      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })

      // Change the parameter to include more people
      setMinAge(20)

      await settle()

      // Now should return all people as they're all older than 20
      expect(rendered.result.state.size).toBe(3)
      expect(rendered.result.state.get(`1`)).toMatchObject({
        id: `1`,
        name: `John Doe`,
        age: 30,
      })
      expect(rendered.result.state.get(`2`)).toMatchObject({
        id: `2`,
        name: `Jane Doe`,
        age: 25,
      })
      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
        age: 35,
      })

      // Change to exclude everyone
      setMinAge(50)

      await settle()

      // Should now be empty
      expect(rendered.result.state.size).toBe(0)

      dispose()
    })
  })

  it(`should stop old query when parameters change`, async () => {
    return createRoot(async (dispose) => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `stop-query-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const [minAge, setMinAge] = createSignal(30)
      const rendered = renderHook(
        (props: { minAge: Accessor<number> }) => {
          return useLiveQuery((q) =>
            q
              .from({ collection })
              .where(({ collection: c }) => gt(c.age, props.minAge()))
              .select(({ collection: c }) => ({
                id: c.id,
                name: c.name,
              })),
          )
        },
        { initialProps: [{ minAge }] },
      )

      // Wait for collection to sync
      await new Promise((resolve) => setTimeout(resolve, 50))

      // Initial query should return only people older than 30
      expect(rendered.result.state.size).toBe(1)
      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })

      // Change the parameter to include more people
      setMinAge(25)

      await settle()

      // Query should now return all people older than 25
      expect(rendered.result.state.size).toBe(2)
      expect(rendered.result.state.get(`1`)).toMatchObject({
        id: `1`,
        name: `John Doe`,
      })
      expect(rendered.result.state.get(`3`)).toMatchObject({
        id: `3`,
        name: `John Smith`,
      })

      // Change to a value that excludes everyone
      setMinAge(50)

      await settle()

      // Should now be empty
      expect(rendered.result.state.size).toBe(0)

      dispose()
    })
  })

  it(`should drop stale keys from state synchronously when parameters narrow`, async () => {
    // Narrowing recompiles into a *new* collection with fewer keys. The
    // observer re-seeds via `includeInitialState`, which only inserts current
    // rows and never deletes the previous collection's keys. `state` must be
    // cleared synchronously so the dropped keys don't linger in the window
    // before the async resource reconciles (this reads `state` with no settle;
    // `data`, rebuilt wholesale, stays correct either way).
    return createRoot(async (dispose) => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `stale-keys-on-narrow-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const [minAge, setMinAge] = createSignal(10)
      const rendered = renderHook(
        (props: { minAge: Accessor<number> }) => {
          return useLiveQuery((q) =>
            q
              .from({ collection })
              .where(({ collection: c }) => gt(c.age, props.minAge()))
              .select(({ collection: c }) => ({ id: c.id })),
          )
        },
        { initialProps: [{ minAge }] },
      )

      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(rendered.result.state.size).toBe(3) // all three ages > 10

      // Narrow to only John Smith (age 35); ids 1 and 2 must not linger.
      setMinAge(32)
      flush()

      expect(rendered.result.state.size).toBe(1)
      expect(rendered.result.state.has(`1`)).toBe(false)
      expect(rendered.result.state.has(`2`)).toBe(false)

      dispose()
    })
  })

  it(`does not resurrect state from a superseded collection's async continuation`, async () => {
    // The resource fetcher awaits toArrayWhenReady(); if the collection is
    // switched while that await is pending, the old continuation must not
    // write its (now stale) rows/status over the new collection's.
    return createRoot(async (dispose) => {
      let beginA: (() => void) | undefined
      let writeA: ((msg: any) => void) | undefined
      let commitA: (() => void) | undefined
      let markReadyA: (() => void) | undefined

      const slowCollection = createCollection<Person>({
        id: `superseded-async-slow`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            beginA = begin
            writeA = write
            commitA = commit
            markReadyA = markReady
            // Stays loading until markReady is called manually.
          },
        },
      })
      const fastCollection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `superseded-async-fast`,
          getKey: (person: Person) => person.id,
          initialData: [initialPersons[0]!],
        }),
      )

      const [useSlow, setUseSlow] = createSignal(true)
      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ persons: useSlow() ? slowCollection : fastCollection })
            .select(({ persons }) => ({ id: persons.id, name: persons.name })),
        )
      })

      await settle()
      expect(rendered.result.collection.status).toBe('loading')

      // Switch collections while the slow fetch is still awaiting readiness.
      setUseSlow(false)
      await settle()
      expect(rendered.result.state.has(`1`)).toBe(true)

      // The superseded collection now becomes ready with different rows; its
      // continuation resolves but must not clobber the current state.
      beginA!()
      writeA!({
        type: `insert`,
        value: {
          id: `stale`,
          name: `Stale Row`,
          age: 99,
          email: `stale@example.com`,
          isActive: false,
          team: `none`,
        },
      })
      commitA!()
      markReadyA!()
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(rendered.result.state.has(`stale`)).toBe(false)
      expect(rendered.result.state.has(`1`)).toBe(true)
      expect(rendered.result().map((p: any) => p.id)).toEqual([`1`])
      expect(rendered.result.collection.status).toBe(`ready`)

      dispose()
    })
  })

  it(`should be able to query a result collection with live updates`, async () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `optimistic-changes-test`,
        getKey: (person: Person) => person.id,
        initialData: initialPersons,
      }),
    )

    // Initial query
    const rendered = renderHook(() => {
      return useLiveQuery((q) =>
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
    })

    // Wait for collection to sync
    await settle()

    // Grouped query derived from initial query
    const groupedLiveQuery = renderHook(() => {
      return useLiveQuery((q) =>
        q
          .from({ queryResult: rendered.result.collection })
          .groupBy(({ queryResult }) => queryResult.team)
          .select(({ queryResult }) => ({
            team: queryResult.team,
            count: count(queryResult.id),
          })),
      )
    })

    // Wait for grouped query to sync
    await settle()

    // Verify initial grouped results
    expect(groupedLiveQuery.result.state.size).toBe(1)
    const teamResult = Array.from(groupedLiveQuery.result.state.values())[0]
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

    await settle()

    // Verify the grouped results include the new team members
    expect(groupedLiveQuery.result.state.size).toBe(2)

    const groupedResults = Array.from(groupedLiveQuery.result.state.values())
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

  it(`optimistic state is dropped after commit`, async () => {
    // Track renders and states
    const renderStates: Array<{
      stateSize: number
      hasTempKey: boolean
      hasPermKey: boolean
      timestamp: number
    }> = []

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

    // Render the hook with a query that joins persons and issues
    const { result } = renderHook(() => {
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

      // Track each render state
      createEffect(
        () =>
          [
            queryResult.state.size,
            queryResult.state.has(`["temp-key","1"]`),
            queryResult.state.has(`["4","1"]`),
          ] as [number, boolean, boolean],
        ([stateSize, hasTempKey, hasPermKey]) => {
          renderStates.push({
            stateSize,
            hasTempKey,
            hasPermKey,
            timestamp: Date.now(),
          })
        },
      )

      return queryResult
    })

    // Wait for collections to sync and verify initial state
    await waitFor(() => {
      expect(result.state.size).toBe(3)
    })

    // Reset render states array for clarity in the remaining test
    renderStates.length = 0

    // Create an optimistic action for adding issues
    type AddIssueInput = {
      title: string
      description: string
      userId: string
    }

    const addIssue = createOptimisticAction<AddIssueInput>({
      onMutate: (issueInput) => {
        // Optimistically insert with temporary key
        issueCollection.insert({
          id: `temp-key`,
          title: issueInput.title,
          description: issueInput.description,
          userId: issueInput.userId,
        })
      },
      mutationFn: async (issueInput) => {
        // Simulate server persistence - in a real app, this would be an API call
        await new Promise((resolve) => setTimeout(resolve, 10)) // Simulate network delay

        // After "server" responds, update the collection with permanent ID using utils
        issueCollection.utils.begin()
        issueCollection.utils.write({
          type: `delete`,
          value: {
            id: `temp-key`,
            title: issueInput.title,
            description: issueInput.description,
            userId: issueInput.userId,
          },
        })
        issueCollection.utils.write({
          type: `insert`,
          value: {
            id: `4`, // Use the permanent ID
            title: issueInput.title,
            description: issueInput.description,
            userId: issueInput.userId,
          },
        })
        issueCollection.utils.commit()

        return { success: true, id: `4` }
      },
    })

    // Perform optimistic insert of a new issue
    const transaction = addIssue({
      title: `New Issue`,
      description: `New Issue Description`,
      userId: `1`,
    })

    // The optimistic publication lands after the current synchronous block;
    // settle one macrotask so the assertions observe it inside the 10ms
    // mutation window (waitFor polls too coarsely to catch it).
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(result.state.size).toBe(4)
    expect(result.state.get(`["temp-key","1"]`)).toMatchObject({
      id: `temp-key`,
      name: `John Doe`,
      title: `New Issue`,
    })
    expect(result.state.get(`["4","1"]`)).toBeUndefined()

    // Wait for the transaction to be committed
    await transaction.when(`settled`)

    await waitFor(() => {
      // Wait for the permanent key to appear
      expect(result.state.get(`["4","1"]`)).toBeDefined()
    })

    // Check if we had any render where the temp key was removed but the permanent key wasn't added yet
    const hadFlicker = renderStates.some(
      (state) =>
        !state.hasTempKey && !state.hasPermKey && state.stateSize === 3,
    )

    expect(hadFlicker).toBe(false)

    // Verify the temporary key is replaced by the permanent one
    expect(result.state.size).toBe(4)
    expect(result.state.get(`["temp-key","1"]`)).toBeUndefined()
    expect(result.state.get(`["4","1"]`)).toMatchObject({
      id: `4`,
      name: `John Doe`,
      title: `New Issue`,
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

  // The accessor's status flags across a first load. A Collection created with
  // `startSync: false` keeps its query loading until its sync reports ready.
  describe(`status flags`, () => {
    // A Collection whose sync hands its transaction controls to the test and
    // then waits for the test to drive them.
    function heldCollection<T extends { id: string }>(id: string) {
      const controls = {
        begin: () => {},
        commit: () => {},
        markReady: () => {},
      }
      const collection = createCollection<T>({
        id,
        getKey: (row) => row.id,
        startSync: false,
        sync: {
          sync: ({ begin, commit, markReady }) => {
            controls.begin = begin
            controls.commit = commit
            controls.markReady = markReady
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })
      return { collection, controls }
    }

    it(`isLoading is true before the first load and false once the Collection is ready`, async () => {
      const { collection, controls } = heldCollection<Person>(`has-loaded-test`)
      const { result } = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )
      })

      expect(result.isLoading).toBe(true)

      // Start sync, then report the first transaction as the ready state.
      collection.preload()
      controls.begin()
      controls.commit()
      controls.markReady()
      collection.insert({
        id: `1`,
        name: `John Doe`,
        age: 35,
        email: `john.doe@example.com`,
        isActive: true,
        team: `team1`,
      })

      // Rows may take a moment to reach the result; the flag follows the
      // Collection's status.
      await waitFor(() => {
        expect(result.isLoading).toBe(false)
      })
    })

    it(`isLoading is false for a pre-created live query Collection that is already syncing`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `pre-created-has-loaded-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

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

      // Let the Collection start syncing before the hook reads it.
      await settle()

      const { result } = renderHook(() => {
        return useLiveQuery(() => liveQueryCollection)
      })

      // A Collection that is already syncing is first read at its current
      // state, with no loading frame before it.
      expect(result.isLoading).toBe(false)
      expect(result.state.size).toBe(1)
    })

    it(`should update isLoading when collection status changes`, async () => {
      const { collection, controls } = heldCollection<Person>(
        `status-change-has-loaded-test`,
      )
      const { result } = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )
      })

      expect(result.isLoading).toBe(true)

      collection.preload()
      controls.begin()
      controls.commit()
      controls.markReady()
      collection.insert({
        id: `1`,
        name: `John Doe`,
        age: 35,
        email: `john.doe@example.com`,
        isActive: true,
        team: `team1`,
      })

      await waitFor(() => {
        expect(result.isLoading).toBe(false)
      })
      expect(result.isReady).toBe(true)
      expect(result.status).toBe(`ready`)
    })

    it(`should maintain isReady state during live updates`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `live-updates-has-loaded-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const { result } = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )
      })

      await waitFor(() => {
        expect(result.isLoading).toBe(false)
      })

      const initialIsReady = result.isReady

      // A live write changes the rows, not the Collection's readiness.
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

      await waitFor(() => {
        expect(result.state.size).toBe(2)
      })

      // isReady should remain true during live updates
      expect(result.isReady).toBe(true)
      expect(result.isReady).toBe(initialIsReady)
    })

    it(`should handle isLoading with complex queries including joins`, async () => {
      const personSource = heldCollection<Person>(`join-has-loaded-persons`)
      const issueSource = heldCollection<Issue>(`join-has-loaded-issues`)

      const { result } = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ issues: issueSource.collection })
            .join({ persons: personSource.collection }, ({ issues, persons }) =>
              eq(issues.userId, persons.id),
            )
            .select(({ issues, persons }) => ({
              id: issues.id,
              title: issues.title,
              name: persons.name,
            })),
        )
      })

      expect(result.isLoading).toBe(true)

      // A join is ready once both of its Collections are.
      for (const { collection, controls } of [personSource, issueSource]) {
        collection.preload()
        controls.begin()
        controls.commit()
        controls.markReady()
      }
      personSource.collection.insert({
        id: `1`,
        name: `John Doe`,
        age: 30,
        email: `john.doe@example.com`,
        isActive: true,
        team: `team1`,
      })
      issueSource.collection.insert({
        id: `1`,
        title: `Issue 1`,
        description: `Issue 1 description`,
        userId: `1`,
      })

      await waitFor(() => {
        expect(result.isReady).toBe(true)
      })
      expect(result.isLoading).toBe(false)
    })

    it(`should handle isLoading with parameterized queries`, async () => {
      return createRoot(async (dispose) => {
        const { collection, controls } = heldCollection<Person>(
          `params-has-loaded-test`,
        )

        const [minAge, setMinAge] = createSignal(30)
        const { result } = renderHook(
          (props: { minAge: Accessor<number> }) => {
            return useLiveQuery((q) =>
              q
                .from({ collection })
                .where(({ collection: c }) => gt(c.age, props.minAge()))
                .select(({ collection: c }) => ({
                  id: c.id,
                  name: c.name,
                })),
            )
          },
          { initialProps: [{ minAge }] },
        )

        expect(result.isLoading).toBe(true)

        collection.preload()
        controls.begin()
        controls.commit()
        controls.markReady()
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

        await waitFor(() => {
          expect(result.isLoading).toBe(false)
        })

        // Change parameters
        setMinAge(25)

        // isReady should remain true even when parameters change
        await waitFor(() => {
          expect(result.isReady).toBe(true)
        })

        dispose()
      })
    })
  })

  describe(`Disabled queries`, () => {
    it(`should handle callback returning undefined with proper state`, async () => {
      return createRoot(async (dispose) => {
        const collection = createCollection(
          mockSyncCollectionOptions<Person>({
            id: `disabled-undefined-test`,
            getKey: (person: Person) => person.id,
            initialData: initialPersons,
          }),
        )

        // The test body runs inside createRoot, so setEnabled writes from
        // an owned scope and needs the ownedWrite opt-in.
        const [enabled, setEnabled] = createSignal(false, { ownedWrite: true })
        const rendered = renderHook(
          (props: { enabled: Accessor<boolean> }) => {
            return useLiveQuery((q) => {
              if (!props.enabled()) return undefined
              return q
                .from({ collection })
                .where(({ collection: c }) => gt(c.age, 30))
                .select(({ collection: c }) => ({
                  id: c.id,
                  name: c.name,
                  age: c.age,
                }))
            })
          },
          { initialProps: [{ enabled }] },
        )

        // When callback returns undefined, should return disabled state
        expect(rendered.result.state.size).toBe(0)
        expect(rendered.result()).toEqual([])
        expect(rendered.result.collection).toBeNull()

        // Enable the query
        setEnabled(true)
        await waitFor(() => {
          expect(rendered.result.collection?.status).toBe('ready')
        })
        expect(rendered.result.state.size).toBe(1) // Only John Smith (age 35)
        expect(rendered.result()).toHaveLength(1)

        // Disable the query again
        setEnabled(false)
        await waitFor(() => {
          expect(rendered.result.collection).toBeNull()
        })

        dispose()
      })
    })

    it(`should handle callback returning null with proper state`, async () => {
      return createRoot(async (dispose) => {
        const collection = createCollection(
          mockSyncCollectionOptions<Person>({
            id: `disabled-null-test`,
            getKey: (person: Person) => person.id,
            initialData: initialPersons,
          }),
        )

        // The test body runs inside createRoot, so setEnabled writes from
        // an owned scope and needs the ownedWrite opt-in.
        const [enabled, setEnabled] = createSignal(false, { ownedWrite: true })
        const rendered = renderHook(
          (props: { enabled: Accessor<boolean> }) => {
            return useLiveQuery((q) => {
              if (!props.enabled()) return null
              return q
                .from({ collection })
                .where(({ collection: c }) => gt(c.age, 30))
                .select(({ collection: c }) => ({
                  id: c.id,
                  name: c.name,
                  age: c.age,
                }))
            })
          },
          { initialProps: [{ enabled }] },
        )

        // When callback returns null, should return disabled state
        expect(rendered.result.state.size).toBe(0)
        expect(rendered.result()).toEqual([])
        expect(rendered.result.collection).toBeNull()

        // Enable the query
        setEnabled(true)
        await waitFor(() => {
          expect(rendered.result.collection?.status).toBe('ready')
        })
        expect(rendered.result.state.size).toBe(1)
        expect(rendered.result()).toHaveLength(1)

        dispose()
      })
    })
  })

  describe(`Loading Integration`, () => {
    it(`should work with Loading boundaries`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-suspense`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      function TestComponent() {
        const query = useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )
        return (
          <ul data-testid="list">
            <For each={query.loaded()}>
              {(person) => (
                <li data-testid={`person-${person.id}`}>{person.name}</li>
              )}
            </For>
          </ul>
        )
      }

      const { findByTestId } = render(() => (
        <Loading fallback={<div data-testid="loading">Loading...</div>}>
          <TestComponent />
        </Loading>
      ))

      // Should eventually show the list with data
      await waitFor(async () => {
        const list = await findByTestId(`list`)
        expect(list).toBeTruthy()
      })

      // Verify data is rendered
      const person1 = await findByTestId(`person-1`)
      expect(person1.textContent).toBe(`John Doe`)

      const person2 = await findByTestId(`person-2`)
      expect(person2.textContent).toBe(`Jane Doe`)

      const person3 = await findByTestId(`person-3`)
      expect(person3.textContent).toBe(`John Smith`)
    })

    it(`should show fallback during loading and data after ready`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-suspense-fallback`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      function TestComponent() {
        const query = useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )
        return (
          <div data-testid="content">
            <span data-testid="count">{query.loaded().length}</span>
          </div>
        )
      }

      const { findByTestId } = render(() => (
        <Loading fallback={<div data-testid="loading">Loading...</div>}>
          <TestComponent />
        </Loading>
      ))

      // Should eventually resolve and show data
      await waitFor(async () => {
        const content = await findByTestId(`content`)
        expect(content).toBeTruthy()
      })

      const countEl = await findByTestId(`count`)
      expect(countEl.textContent).toBe(`3`)
    })
  })

  describe(`Loading ownership`, () => {
    /**
     * A gated owner can disappear before its initial preload settles. Its
     * later completion belongs to that disposed owner and must not publish
     * resource state or touch the released preload observer.
     */
    it(`discards a pending preload after its Loading owner unmounts`, async () => {
      let markReady: (() => void) | undefined
      const source = createCollection<Person>({
        id: `solid-loading-abandoned-pending-preload`,
        getKey: (row) => row.id,
        sync: {
          sync: ({ begin, write, commit, markReady: ready }) => {
            begin()
            write({ type: `insert`, value: initialPersons[0]! })
            commit()
            markReady = ready
          },
        },
      })
      let queryCollection: Collection<any, any, any> | undefined
      let readAbandoned: (() => unknown) | undefined
      let readAbandonedStatus: (() => string) | undefined

      function Pending() {
        const query = useLiveQuery((q) => q.from({ person: source }))
        queryCollection = untrack(() => query.collection)
        readAbandoned = () => query()
        readAbandonedStatus = () => query.status
        return (
          <span data-testid="pending-person">{query.loaded()[0]?.name}</span>
        )
      }

      const view = render(() => (
        <Loading fallback={<div data-testid="pending-waiting">Waiting</div>}>
          <Pending />
        </Loading>
      ))

      try {
        await waitFor(() => expect(markReady).toBeDefined())
        expect(view.getByTestId(`pending-waiting`)).toBeTruthy()
        view.unmount()
        markReady!()
        await queryCollection!.preload()
        await waitFor(() => expect(queryCollection!.status).toBe(`cleaned-up`))
        expect(readAbandonedStatus!()).not.toBe(`error`)
        expect(readAbandoned!).not.toThrow()
      } finally {
        view.unmount()
        await source.cleanup()
      }
    })

    /**
     * A query that becomes ready while a sibling still waits has settled its
     * gate, but the boundary has not revealed the sibling yet. The binding
     * must keep that live-query Collection alive until the boundary reaches
     * commit, or until the owner is abandoned, and then ordinary 1 ms
     * retirement applies after unmount.
     */
    it.each([`commit`, `abandon`] as const)(
      `retains a ready sibling until the Loading boundary reaches %s`,
      async (outcome) => {
        type Controls = { markReady: () => void }
        const controls: Array<Controls> = []
        const makePendingSource = (id: string, person: Person) =>
          createCollection<Person>({
            id,
            getKey: (row) => row.id,
            sync: {
              sync: ({ begin, write, commit, markReady }) => {
                begin()
                write({ type: `insert`, value: person })
                commit()
                controls.push({ markReady })
              },
            },
          })
        const first = makePendingSource(
          `solid-loading-retained-first`,
          initialPersons[0]!,
        )
        const second = makePendingSource(
          `solid-loading-retained-second`,
          initialPersons[1]!,
        )
        let firstQueryCollection: Collection<any, any, any> | undefined

        function First() {
          const query = useLiveQuery((q) => q.from({ person: first }))
          firstQueryCollection = untrack(() => query.collection)
          return (
            <span data-testid="loading-first">{query.loaded()[0]?.name}</span>
          )
        }

        function Second() {
          const query = useLiveQuery((q) => q.from({ person: second }))
          return (
            <span data-testid="loading-second">{query.loaded()[0]?.name}</span>
          )
        }

        vi.useFakeTimers()
        const view = render(() => (
          <Loading fallback={<div data-testid="sibling-waiting">Waiting</div>}>
            <First />
            <Second />
          </Loading>
        ))

        try {
          expect(controls).toHaveLength(2)
          controls[0]!.markReady()
          await firstQueryCollection!.preload()
          await vi.advanceTimersByTimeAsync(100)
          vi.useRealTimers()
          expect(firstQueryCollection!.status).not.toBe(`cleaned-up`)

          if (outcome === `commit`) {
            controls[1]!.markReady()
            expect((await view.findByTestId(`loading-first`)).textContent).toBe(
              `John Doe`,
            )
            expect(
              (await view.findByTestId(`loading-second`)).textContent,
            ).toBe(`Jane Doe`)
          }

          view.unmount()
          await waitFor(() =>
            expect(firstQueryCollection!.status).toBe(`cleaned-up`),
          )
        } finally {
          vi.useRealTimers()
          view.unmount()
          await first.cleanup()
          await second.cleanup()
        }
      },
    )
  })

  describe(`eager rendering during sync`, () => {
    it(`should show filtered results during sync while still loading`, async () => {
      let syncBegin: (() => void) | undefined
      let syncWrite: ((op: any) => void) | undefined
      let syncCommit: (() => void) | undefined
      let syncMarkReady: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `eager-filter-test-solid`,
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

      const { result } = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => eq(persons.team, `team1`))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
              team: persons.team,
            })),
        )
      })

      // Start sync
      collection.preload()

      await new Promise((resolve) => setTimeout(resolve, 10))

      expect(result.status).toBe(`loading`)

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

      // Should only show team1 members, even while loading
      await waitFor(() => {
        expect(result.state.size).toBe(2)
      })
      expect(result.status).toBe(`loading`)
      expect(result()).toHaveLength(2)
      expect(result().every((p) => p.team === `team1`)).toBe(true)

      // Mark ready
      syncMarkReady!()

      await waitFor(() => {
        expect(result.status).not.toBe(`loading`)
      })
      expect(result.state.size).toBe(2)
    })

    it(`should show join results during sync while still loading`, async () => {
      let userSyncBegin: (() => void) | undefined
      let userSyncWrite: ((op: any) => void) | undefined
      let userSyncCommit: (() => void) | undefined
      let userSyncMarkReady: (() => void) | undefined

      let issueSyncBegin: (() => void) | undefined
      let issueSyncWrite: ((op: any) => void) | undefined
      let issueSyncCommit: (() => void) | undefined
      let issueSyncMarkReady: (() => void) | undefined

      const personCollection = createCollection<Person>({
        id: `eager-join-persons-solid`,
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
        id: `eager-join-issues-solid`,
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
              userName: persons.name,
            })),
        )
      })

      // Start sync for both
      personCollection.preload()
      issueCollection.preload()

      await new Promise((resolve) => setTimeout(resolve, 10))

      expect(result.status).toBe(`loading`)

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

      await new Promise((resolve) => setTimeout(resolve, 10))

      expect(result.status).toBe(`loading`)
      expect(result.state.size).toBe(0) // No joins yet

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

      // Should see join result even while loading
      await waitFor(() => {
        expect(result.state.size).toBe(1)
      })
      expect(result.status).toBe(`loading`)
      expect(result()).toHaveLength(1)
      expect(result()[0]).toMatchObject({
        id: `1`,
        title: `First Issue`,
        userName: `John Doe`,
      })

      // Mark both as ready
      userSyncMarkReady!()
      issueSyncMarkReady!()

      await waitFor(() => {
        expect(result.status).not.toBe(`loading`)
      })
      expect(result.state.size).toBe(1)
    })

    it(`should show state while the query is still loading`, async () => {
      let syncBegin: (() => void) | undefined
      let syncWrite: ((op: any) => void) | undefined
      let syncCommit: (() => void) | undefined
      let syncMarkReady: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `eager-execution-test-solid`,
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

      const { result } = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .where(({ persons }) => gt(persons.age, 30))
            .select(({ persons }) => ({
              id: persons.id,
              name: persons.name,
            })),
        )
      })

      // Initially isLoading should be true
      expect(result.status).toBe(`loading`)
      expect(result.state.size).toBe(0)
      expect(result()).toEqual([])

      // Start sync manually
      collection.preload()

      await new Promise((resolve) => setTimeout(resolve, 10))

      // Still loading
      expect(result.status).toBe(`loading`)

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

      // Data should be visible even though still loading
      await waitFor(() => {
        expect(result.state.size).toBe(1)
      })
      expect(result.status).toBe(`loading`) // Still loading
      expect(result()).toHaveLength(1)
      expect(result()[0]).toMatchObject({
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

      // More data should be visible
      await waitFor(() => {
        expect(result.state.size).toBe(2)
      })
      expect(result.status).toBe(`loading`) // Still loading
      expect(result()).toHaveLength(2)

      // Now mark as ready
      syncMarkReady!()

      // Should now be ready
      await waitFor(() => {
        expect(result.status).not.toBe(`loading`)
      })
      expect(result.state.size).toBe(2)
      expect(result()).toHaveLength(2)
    })
  })

  it(`should update isReady when source collection is marked ready with no data`, async () => {
    let syncMarkReady: (() => void) | undefined

    const collection = createCollection<Person>({
      id: `ready-no-data-test-solid`,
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

    const { result } = renderHook(() => {
      return useLiveQuery((q) =>
        q
          .from({ persons: collection })
          .where(({ persons }) => gt(persons.age, 30))
          .select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
      )
    })

    // Initially isLoading should be true
    expect(result.status).toBe(`loading`)
    expect(result.isReady).toBe(false)
    expect(result.state.size).toBe(0)
    expect(result()).toEqual([])

    // Start sync manually
    collection.preload()

    await new Promise((resolve) => setTimeout(resolve, 10))

    // Still loading
    expect(result.status).toBe(`loading`)
    expect(result.isReady).toBe(false)

    // Mark ready without any data commits
    syncMarkReady!()

    // Should now be ready, even with no data
    await waitFor(() => {
      expect(result.isReady).toBe(true)
    })
    expect(result.status).not.toBe(`loading`)
    expect(result.state.size).toBe(0) // Still no data
    expect(result()).toEqual([]) // Empty array
    expect(result.status).toBe(`ready`)
  })

  describe(`Fine-grained reactivity`, () => {
    it(`should only trigger reactive updates for the row whose field changed, not all rows`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `fine-grained-test`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      // Track how many times each row's name effect fires
      const nameEffectCounts: Record<string, number> = {}

      function RowComponent(props: { person: { id: string; name: string } }) {
        const id = props.person.id
        // createEffect fires once initially and again each time person.name changes
        createEffect(
          () => props.person.name,
          () => {
            nameEffectCounts[id] = (nameEffectCounts[id] || 0) + 1
          },
        )
        return <li data-testid={`person-${id}`}>{props.person.name}</li>
      }

      function TestComponent() {
        const query = useLiveQuery((q) =>
          q.from({ persons: collection }).select(({ persons }) => ({
            id: persons.id,
            name: persons.name,
          })),
        )

        return (
          <ul data-testid="list">
            <For each={query()}>
              {(person) => <RowComponent person={person} />}
            </For>
          </ul>
        )
      }

      const { findByTestId } = render(() => <TestComponent />)

      // Wait for initial render
      await waitFor(async () => {
        const list = await findByTestId(`list`)
        expect(list.children.length).toBe(3)
      })

      // Record initial effect counts (each fires once during initial render)
      const initialCounts = { ...nameEffectCounts }
      expect(initialCounts[`1`]).toBeGreaterThanOrEqual(1)
      expect(initialCounts[`2`]).toBeGreaterThanOrEqual(1)
      expect(initialCounts[`3`]).toBeGreaterThanOrEqual(1)

      // Update only person 1's name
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

      // Wait for the update to propagate
      await waitFor(async () => {
        const person1 = await findByTestId(`person-1`)
        expect(person1.textContent).toBe(`John Updated`)
      })

      // Person 1's name effect should have fired again (name changed)
      expect(nameEffectCounts[`1`]).toBeGreaterThan(initialCounts[`1`]!)
      // Persons 2 and 3's name effects should NOT have fired again
      expect(nameEffectCounts[`2`]).toBe(initialCounts[`2`])
      expect(nameEffectCounts[`3`]).toBe(initialCounts[`3`])
    })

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

    it(`should return undefined when findOne matches no rows`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-empty`,
          getKey: (person: Person) => person.id,
          initialData: initialPersons,
        }),
      )

      const rendered = renderHook(() => {
        return useLiveQuery((q) =>
          q
            .from({ collection })
            .where(({ collection: c }) => eq(c.id, `nonexistent`))
            .findOne(),
        )
      })

      // Wait for collection to be ready
      await waitFor(() => {
        expect(rendered.result.collection.status).toBe('ready')
      })

      expect(rendered.result()).toBeUndefined()
    })

    it(`should reflect live updates, deletes, and inserts through findOne`, async () => {
      const collection = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `test-persons-findone-live`,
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

      await waitFor(() => {
        expect(rendered.result()).toMatchObject({ id: `3`, name: `John Smith` })
      })

      collection.utils.begin()
      collection.utils.write({
        type: `update`,
        value: {
          id: `3`,
          name: `John Smith Updated`,
          age: 50,
          email: `js@example.com`,
          isActive: true,
          team: `team3`,
        },
      })
      collection.utils.commit()

      await waitFor(() => {
        expect(rendered.result()).toMatchObject({
          id: `3`,
          name: `John Smith Updated`,
        })
      })

      collection.utils.begin()
      collection.utils.write({
        type: `delete`,
        value: {
          id: `3`,
          name: `John Smith Updated`,
          age: 50,
          email: `js@example.com`,
          isActive: true,
          team: `team3`,
        },
      })
      collection.utils.commit()

      await waitFor(() => {
        expect(rendered.result()).toBeUndefined()
      })

      collection.utils.begin()
      collection.utils.write({
        type: `insert`,
        value: {
          id: `3`,
          name: `John Smith Reborn`,
          age: 45,
          email: `jsr@example.com`,
          isActive: true,
          team: `team3`,
        },
      })
      collection.utils.commit()

      await waitFor(() => {
        expect(rendered.result()).toMatchObject({
          id: `3`,
          name: `John Smith Reborn`,
        })
      })
    })

    it(`keeps conditional findOne data empty while disabled`, async () => {
      return createRoot(async (dispose) => {
        const collection = createCollection(
          mockSyncCollectionOptions<Person>({
            id: `disabled-find-one-solid`,
            getKey: (person: Person) => person.id,
            initialData: initialPersons,
          }),
        )
        const [enabled, setEnabled] = createSignal(false, {
          ownedWrite: true,
        })
        const rendered = renderHook(() =>
          useLiveQuery((q) =>
            enabled()
              ? q
                  .from({ collection })
                  .where(({ collection: person }) => eq(person.id, `3`))
                  .findOne()
              : null,
          ),
        )

        expect(rendered.result.status).toBe(`disabled`)
        expect(rendered.result()).toEqual([])

        setEnabled(true)
        await waitFor(() => {
          expect(rendered.result()).toMatchObject({ id: `3` })
        })

        setEnabled(false)
        await waitFor(() => {
          expect(rendered.result.status).toBe(`disabled`)
        })
        expect(rendered.result()).toEqual([])
        dispose()
      })
    })
  })

  it(`should resync first change after collection switch instead of patching stale row indexes`, async () => {
    const oldSource = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `first-change-old-source`,
        getKey: (person: Person) => person.id,
        initialData: [
          {
            id: `same`,
            name: `Old Same`,
            age: 30,
            email: `old.same@example.com`,
            isActive: true,
            team: `old`,
          },
          {
            id: `old-only`,
            name: `Old Only`,
            age: 31,
            email: `old.only@example.com`,
            isActive: true,
            team: `old`,
          },
        ],
      }),
    )

    // The new source starts without rows and readies when the test says so:
    // the switch lands while the new collection's first load is in flight.
    const newSource = createCollection(
      mockSyncCollectionOptionsNoInitialState<Person>({
        id: `first-change-new-source`,
        getKey: (person: Person) => person.id,
      }),
    )

    const oldLiveQuery = createLiveQueryCollection({
      query: (q) =>
        q.from({ persons: oldSource }).select(({ persons }) => ({
          id: persons.id,
          name: persons.name,
        })),
      startSync: true,
    })

    const newLiveQuery = createLiveQueryCollection({
      query: (q) =>
        q.from({ persons: newSource }).select(({ persons }) => ({
          id: persons.id,
          name: persons.name,
        })),
      startSync: true,
    })

    // `query()` returns the current rows at once and waits for nothing, so
    // the switch lands while the new collection is still loading.
    const [activeCollection, setActiveCollection] = createSignal(oldLiveQuery)

    const rendered = renderHook(() => useLiveQuery(activeCollection))

    await waitFor(() => {
      expect(new Set(rendered.result().map((person) => person.id))).toEqual(
        new Set([`same`, `old-only`]),
      )
      expect(rendered.result()).toHaveLength(2)
    })

    setActiveCollection(newLiveQuery)
    await waitFor(() =>
      expect(rendered.result.collection.status).toBe(`loading`),
    )

    newSource.utils.begin()
    newSource.utils.write({
      type: `insert`,
      value: {
        id: `new-only`,
        name: `New Only`,
        age: 40,
        email: `new.only@example.com`,
        isActive: true,
        team: `new`,
      },
    })
    newSource.utils.write({
      type: `insert`,
      value: {
        id: `same`,
        name: `New Same`,
        age: 41,
        email: `new.same@example.com`,
        isActive: true,
        team: `new`,
      },
    })
    newSource.utils.commit()
    // The first change after the switch.
    newSource.update(`same`, (draft) => {
      draft.name = `New Same Updated`
    })

    await waitFor(() => {
      expect(new Set(rendered.result().map((person) => person.id))).toEqual(
        new Set([`new-only`, `same`]),
      )
      expect(rendered.result()).toHaveLength(2)
      expect(
        rendered.result().find((person) => person.id === `same`),
      ).toMatchObject({
        name: `New Same Updated`,
      })
    })
    expect(rendered.result.collection.status).toBe(`loading`)
  })

  it(`a superseded collection's late error does not poison the replacement`, async () => {
    // Both sources start without rows and ready when the test says so: the
    // gate awaits a preload only while its collection is not ready.
    const sourceA = createCollection(
      mockSyncCollectionOptionsNoInitialState<Person>({
        id: `late-error-source-a`,
        getKey: (p) => p.id,
      }),
    )
    const sourceB = createCollection(
      mockSyncCollectionOptionsNoInitialState<Person>({
        id: `late-error-source-b`,
        getKey: (p) => p.id,
      }),
    )

    const liveA = createLiveQueryCollection({
      query: (q) =>
        q.from({ persons: sourceA }).select(({ persons }) => ({
          id: persons.id,
        })),
      startSync: false,
    })
    const liveB = createLiveQueryCollection({
      query: (q) =>
        q.from({ persons: sourceB }).select(({ persons }) => ({
          id: persons.id,
        })),
      startSync: false,
    })

    // liveA's preload never settles until we reject it: after the hook has
    // already moved on to liveB. The gate awaits it (the observer's preload
    // routes here); the ungated rows do not.
    let rejectA: ((error: unknown) => void) | undefined
    liveA.preload = () =>
      new Promise((_resolve, reject) => {
        rejectA = reject
      })

    const [useA, setUseA] = createSignal(true)
    let rows: Accessor<Array<{ id: string }>> | undefined
    const view = render(() => {
      const query = useLiveQuery(() => (useA() ? liveA : liveB))
      rows = query
      return (
        <Loading fallback={<div data-testid="waiting">Waiting</div>}>
          <For each={query.loaded()}>
            {(person) => <li data-testid="gated">{person.id}</li>}
          </For>
        </Loading>
      )
    })

    // The query starts each source when it subscribes to it.
    await settle()
    sourceA.utils.begin()
    sourceA.utils.write({ type: `insert`, value: initialPersons[0]! })
    sourceA.utils.commit()
    await waitFor(() => {
      expect(rows!()).toMatchObject([{ id: `1` }])
    })
    // Ungated rows are visible while the gate still waits.
    await waitFor(() => expect(view.getByTestId(`waiting`)).toBeTruthy())

    setUseA(false)
    await settle()
    sourceB.utils.begin()
    sourceB.utils.write({ type: `insert`, value: initialPersons[1]! })
    sourceB.utils.commit()
    await waitFor(() => {
      expect(rows!()).toMatchObject([{ id: `2` }])
    })
    sourceB.utils.markReady()
    await waitFor(() =>
      expect(
        view.getAllByTestId(`gated`).map((item) => item.textContent),
      ).toEqual([`2`]),
    )

    rejectA!(new Error(`late error from superseded collection`))
    await settle()

    expect(() => rows!()).not.toThrow()
    expect(rows!()).toMatchObject([{ id: `2` }])
    expect(
      view.getAllByTestId(`gated`).map((item) => item.textContent),
    ).toEqual([`2`])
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

  describe(`Errored boundary`, () => {
    it(`should throw when reading an errored query`, async () => {
      const collection = createCollection<Person>({
        id: `errored-throw-test`,
        getKey: (p: Person) => p.id,
        sync: {
          sync: () => {
            throw new Error(`conformance: sync failure`)
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })
      try {
        collection.startSyncImmediate()
      } catch {
        // expected: the engine catches the sync error and crashes the collection
      }

      const { result } = renderHook(() => useLiveQuery(() => collection))

      // A throwing sync function crashes the Collection: it can no longer
      // serve reads, so the status is `crashed`, not a loading error.
      await waitFor(() => expect(result.collection.status).toBe('crashed'))
      expect(() => result()).toThrow(Error)
    })
  })

  describe(`loaded gating`, () => {
    it(`Loading shows fallback during initial load, data after ready`, async () => {
      let syncMarkReady: (() => void) | undefined

      const collection = createCollection<Person>({
        id: `loading-initial-test`,
        getKey: (person: Person) => person.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            syncMarkReady = markReady
            begin()
            write({
              type: `insert`,
              value: {
                id: `1`,
                name: `John Doe`,
                age: 35,
                email: `j@e.com`,
                isActive: true,
                team: `team1`,
              },
            })
            commit()
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      function TestComp() {
        const query = useLiveQuery((q) =>
          q
            .from({ persons: collection })
            .select(({ persons }) => ({ id: persons.id, name: persons.name })),
        )
        return (
          <Loading fallback={<div data-testid="loading">Loading</div>}>
            <div data-testid="content">
              <For each={query.loaded()}>
                {(person) => <div>{person.name}</div>}
              </For>
            </div>
          </Loading>
        )
      }

      const { queryByTestId } = render(() => <TestComp />)
      collection.preload()

      // While loading: <Loading> fallback must be visible
      await waitFor(() => {
        expect(queryByTestId(`loading`)).toBeTruthy()
      })

      // Mark ready — content must appear
      syncMarkReady!()
      await waitFor(() => {
        expect(queryByTestId(`content`)).toBeTruthy()
        expect(queryByTestId(`loading`)).toBeNull()
      })
    })

    it(`isPending returns true during revalidation while new collection loads`, async () => {
      let secondSyncMarkReady: (() => void) | undefined
      const source1 = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `ispending-reval-source-1`,
          getKey: (p: Person) => p.id,
          initialData: initialPersons,
        }),
      )
      const source2 = createCollection<Person>({
        id: `ispending-reval-source-2`,
        getKey: (p: Person) => p.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            secondSyncMarkReady = markReady
            begin()
            write({
              type: `insert`,
              value: { ...initialPersons[0]!, name: `Updated` },
            })
            commit()
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      const [useFirst, setUseFirst] = createSignal(true)

      const { result } = renderHook(() =>
        useLiveQuery((q) =>
          q
            .from({ persons: useFirst() ? source1 : source2 })
            .select(({ persons }) => ({ id: persons.id, name: persons.name })),
        ),
      )

      await waitFor(() => expect(result.status).toBe('ready'))
      expect(isPending(() => result.loaded())).toBe(false)

      // Switch to source2 (not yet ready) — isPending must be true
      source2.preload()
      setUseFirst(false)
      flush()

      // Still loading — check before ready
      expect(result.status).toBe('loading')
      expect(isPending(() => result.loaded())).toBe(true)

      // Now ready
      secondSyncMarkReady!()
      await waitFor(() => expect(result.status).toBe('ready'))
      expect(isPending(() => result.loaded())).toBe(false)
    })

    it(`gated rows stay visible with stale data during revalidation`, async () => {
      let secondMarkReady: (() => void) | undefined
      const source1 = createCollection(
        mockSyncCollectionOptions<Person>({
          id: `reval-hold-source-1`,
          getKey: (p: Person) => p.id,
          initialData: initialPersons,
        }),
      )
      const source2 = createCollection<Person>({
        id: `reval-hold-source-2`,
        getKey: (p: Person) => p.id,
        startSync: false,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            secondMarkReady = markReady
            begin()
            initialPersons
              .slice(0, 2)
              .forEach((p) => write({ type: `insert`, value: p }))
            commit()
          },
        },
        onInsert: () => Promise.resolve(),
        onUpdate: () => Promise.resolve(),
        onDelete: () => Promise.resolve(),
      })

      const [useFirst, setUseFirst] = createSignal(true)

      function TestComp() {
        const query = useLiveQuery((q) =>
          q
            .from({ persons: useFirst() ? source1 : source2 })
            .select(({ persons }) => ({ id: persons.id, name: persons.name })),
        )
        return (
          <Loading fallback={<div data-testid="loading">Loading</div>}>
            <div data-testid="content">{`${query.loaded().length} items`}</div>
          </Loading>
        )
      }

      const { queryByTestId } = render(() => <TestComp />)

      await waitFor(() => expect(queryByTestId(`content`)).toBeTruthy())
      expect(queryByTestId(`content`)!.textContent).toContain(`3 items`)

      // Switch to loading source — the Loading hold keeps the old rows visible
      source2.preload()
      setUseFirst(false)
      flush()

      // Revalidation keeps rendered content visible — no fallback flash
      expect(queryByTestId(`content`)).toBeTruthy()
      expect(queryByTestId(`loading`)).toBeNull()

      // After ready, content updates
      secondMarkReady!()
      await waitFor(() => {
        expect(queryByTestId(`content`)!.textContent).toContain(`2 items`)
      })
    })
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
