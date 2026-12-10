import { createCollection, createLiveQueryCollection, eq } from '@tanstack/db'
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest'
import { PowerSyncClient, powerSyncCollectionOptions } from '../src/index.js'
import { FakeService } from './fake-service'
import type { PowerSyncCollectionOptions } from '../src/index.js'

type Part = { id: number; name: string }
type Line = { id: string; partId: number; quantity: number }

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function setup() {
  const service = new FakeService()
  const client = new PowerSyncClient({
    endpoint: 'http://localhost:8080',
    getToken: () => 'token',
    fetch: service.fetch,
    retryDelayMs: 1,
  })
  return { service, client }
}

const parsePart = (row: Record<string, unknown>): Part => ({
  id: Number(row.id),
  name: String(row.name),
})

function parts(
  client: PowerSyncClient,
  options: {
    parse?: (row: Record<string, unknown>) => Part
    onInsert?: PowerSyncCollectionOptions<Part>['onInsert']
    onUpdate?: PowerSyncCollectionOptions<Part>['onUpdate']
    onDelete?: PowerSyncCollectionOptions<Part>['onDelete']
  } = {},
) {
  const collection = createCollection(
    powerSyncCollectionOptions({
      client,
      table: 'parts',
      streams: [{ name: 'parts' }],
      numericIds: true,
      parse: options.parse ?? parsePart,
      onInsert: options.onInsert,
      onUpdate: options.onUpdate,
      onDelete: options.onDelete,
    }),
  )
  cleanups.push(() => collection.cleanup())
  return collection
}

it('keys rows by the parsed numeric id', async () => {
  const { service, client } = setup()
  const collection = parts(client)
  expectTypeOf(collection.get).parameter(0).toEqualTypeOf<number>()
  const ready = collection.preload()
  await service.waitForRequest(1)
  service.sync('a', 'parts', { '5': { name: 'bolt' }, '10': { name: 'nut' } })
  await ready

  expect(collection.get(5)).toMatchObject({ id: 5, name: 'bolt' })
  expect(collection.get(10)).toMatchObject({ id: 10, name: 'nut' })
  expect([...collection.keys()].sort()).toEqual([10, 5].sort())

  // A removal from the service deletes the numeric key.
  service.checkpoint(['a'])
  service.remove('a', 'parts', '5')
  service.complete()
  await vi.waitFor(() => expect(collection.has(5)).toBe(false))
  expect(collection.get(10)?.name).toBe('nut')
})

it('joins numeric keys with integer foreign keys', async () => {
  const { service, client } = setup()
  const partCollection = parts(client)
  const lineCollection = createCollection(
    powerSyncCollectionOptions({
      client,
      table: 'lines',
      streams: [{ name: 'lines' }],
      parse: (row): Line => ({
        id: String(row.id),
        partId: Number(row.part_id),
        quantity: Number(row.quantity),
      }),
    }),
  )
  cleanups.push(() => lineCollection.cleanup())
  const ready = Promise.all([
    partCollection.preload(),
    lineCollection.preload(),
  ])
  await service.waitForRequest(1)
  service.checkpoint(['a'])
  service.put('a', 'parts', '5', { name: 'bolt' })
  service.put('a', 'lines', 'l1', { part_id: 5, quantity: 3 })
  service.complete()
  await ready

  const joined = createLiveQueryCollection((q) =>
    q
      .from({ line: lineCollection })
      .join({ part: partCollection }, ({ line, part }) =>
        eq(line.partId, part.id),
      )
      .select(({ line, part }) => ({
        quantity: line.quantity,
        name: part.name,
      })),
  )
  cleanups.push(() => joined.cleanup())
  await joined.preload()
  expect(joined.toArray).toMatchObject([{ quantity: 3, name: 'bolt' }])
})

it('passes numeric keys to mutation handlers', async () => {
  const { service, client } = setup()
  const updated: Array<unknown> = []
  const deleted: Array<unknown> = []
  const collection = parts(client, {
    onUpdate: async ({ transaction }) => {
      for (const m of transaction.mutations) updated.push(m.key)
    },
    onDelete: async ({ transaction }) => {
      for (const m of transaction.mutations) deleted.push(m.key)
    },
  })
  const ready = collection.preload()
  await service.waitForRequest(1)
  service.sync('a', 'parts', { '5': { name: 'bolt' } })
  await ready

  await collection
    .update(5, (draft) => {
      draft.name = 'screw'
    })
    .when('settled')
  await collection.delete(5).when('settled')
  expect(updated).toEqual([5])
  expect(deleted).toEqual([5])
})

it.each([
  ['a non-canonical id', '05', parsePart],
  ['an id beyond safe integers', '9007199254740993', parsePart],
  [
    'a parse that keeps the string id',
    '5',
    (row: Record<string, unknown>) =>
      row.id === '5' ? (row as unknown as Part) : parsePart(row),
  ],
])('stops syncing when parse returns %s', async (_, id, parse) => {
  const { service, client } = setup()
  const collection = parts(client, { parse })
  const ready = collection.preload()
  await service.waitForRequest(1)
  service.sync('a', 'parts', { '1': { name: 'ok' } })
  await ready

  service.sync('a', 'parts', { [id]: { name: 'bad' } })
  await vi.waitFor(() =>
    expect(collection.health.error?.message).toMatch(/numericIds/),
  )
  expect([...collection.keys()]).toEqual([1])
})

it('ignores removals of ids that no numeric key can have', async () => {
  const { service, client } = setup()
  const collection = parts(client)
  const ready = collection.preload()
  await service.waitForRequest(1)
  service.sync('a', 'parts', { '5': { name: 'bolt' } })
  await ready

  service.checkpoint(['a'])
  service.remove('a', 'parts', '05')
  service.remove('a', 'parts', '5')
  service.complete()
  await vi.waitFor(() => expect(collection.size).toBe(0))
  expect(collection.health.error).toBeFalsy()
})

it('rejects local inserts whose id is not a safe integer', () => {
  const { client } = setup()
  const collection = parts(client, { onInsert: async () => {} })
  expect(() => collection.insert({ id: 1.5, name: 'half' })).toThrow(
    /safe integer/,
  )
})

it('requires numericIds exactly when parse returns a number id', () => {
  const { client } = setup()
  // @ts-expect-error numericIds is required for a number id
  powerSyncCollectionOptions({
    client,
    table: 'parts',
    parse: parsePart,
  })
  // @ts-expect-error numericIds is only for number ids
  powerSyncCollectionOptions({
    client,
    table: 'tasks',
    numericIds: true,
    parse: (row) => row as { id: string },
  })
  const strings = powerSyncCollectionOptions({
    client,
    table: 'tasks',
    parse: (row) => row as { id: string },
  })
  expectTypeOf(strings.getKey).returns.toEqualTypeOf<string>()
  const numbers = powerSyncCollectionOptions({
    client,
    table: 'parts',
    numericIds: true,
    parse: parsePart,
  })
  expectTypeOf(numbers.getKey).returns.toEqualTypeOf<number>()
})
