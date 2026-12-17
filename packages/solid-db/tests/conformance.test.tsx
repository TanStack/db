/**
 * Solid run of the shared live-query conformance suite: the ordinary
 * scenarios that have not moved into conformance oracles yet. The driver lives
 * in conformance-driver.tsx; conformance-oracle.test.tsx registers the
 * conformance oracles with the same driver.
 *
 * All registered scenarios must pass; the driver has no whole-test waivers.
 */
import { createCollection, localOnlyCollectionOptions } from '@tanstack/db'
import { onCleanup } from 'solid-js'
import { describe, expect, it } from 'vitest'
import { runSuite } from '../../db/tests/conformance/suite'
import { expectPublishedRows } from '../../db/tests/conformance/publication-laws-oracle'
import { runRowSnapshotHistories } from '../../db/tests/conformance/row-snapshot-oracle'
import { selectedRowKeys } from '../../db/tests/conformance/result-laws'
import { inRoot, makeHandle, solidDriver } from './conformance-driver'
import type { ConformanceResult } from '../../db/tests/conformance/contract'

describe(`owned native scope setup`, () => {
  it(`keeps a successful scope alive until explicit disposal`, () => {
    let calls = 0
    const handle = inRoot(() => {
      onCleanup(() => {
        calls++
      })
      return 7
    })
    expect(calls).toBe(0)
    handle.dispose()
    expect(calls).toBe(1)
  })

  it.each([false, true])(
    `disposes failed setup and retains errors, cleanupFails=%s`,
    (cleanupFails) => {
      const primary = new Error(`scope setup failure`)
      const secondary = new Error(`scope cleanup failure`)
      let calls = 0
      let caught: unknown
      try {
        inRoot(() => {
          onCleanup(() => {
            calls++
            if (cleanupFails) throw secondary
          })
          throw primary
        })
      } catch (error) {
        caught = error
      }
      expect(calls).toBe(1)
      if (cleanupFails) {
        expect(caught).toBeInstanceOf(AggregateError)
        expect((caught as AggregateError).errors).toEqual([primary, secondary])
        expect((caught as AggregateError).cause).toBe(primary)
      } else expect(caught).toBe(primary)
    },
  )
})

runSuite(solidDriver)

// The reported source is local-only. Keep that receiving path on the same
// snapshot law and histories as the adapter suite's controlled sync source.
it.each([`callback`, `config`, `collection`] as const)(
  `preserves local-only row snapshots through the %s input`,
  async (input) => {
    await runRowSnapshotHistories(
      {
        ...solidDriver,
        name: `solid-local-only`,
        snapshotSourceUsesDraft: true,
        makeSource<T extends { id: string }>(
          initialData: ReadonlyArray<T>,
          collectionId?: string,
          options?: { rowUpdateMode?: `full` },
        ) {
          const collection = createCollection(
            localOnlyCollectionOptions<T>({
              id: collectionId,
              getKey: (row) => row.id,
              initialData: [...initialData],
            }),
          )
          return {
            collection,
            insert: (row: T) => {
              collection.insert(row)
            },
            update: (row: T) => {
              return collection.update(row.id, (draft) => {
                // Local-only sync already replaces full rows. Remove omitted
                // keys from the draft when the shared history requests it.
                if (options?.rowUpdateMode === `full`)
                  for (const key of selectedRowKeys(draft))
                    if (!Object.hasOwn(row, key))
                      Reflect.deleteProperty(draft, key)
                Object.assign(draft, row)
              })
            },
            remove: (row: T) => {
              collection.delete(row.id)
            },
          }
        },
      },
      input,
      `sync`,
    )
  },
)

it(`preserves raw result types through the actual driver reader`, () => {
  const rawData = [{ id: `a`, value: undefined }]
  const raw = Object.assign(() => rawData, {
    state: new Map(),
    status: `disabled`,
    isReady: false,
    isLoadingError: false,
    isCrashed: false,
    isSyncError: false,
    isEnabled: false,
  })
  const handle = makeHandle(
    () => raw,
    () => {},
  )
  try {
    const healthy = handle.current()
    expect(healthy.data).toBe(rawData)
    expect(healthy.state).toBe(raw.state)
    expect(healthy.isReady).toBe(false)
    expect(healthy.isLoadingError).toBe(false)
    expect(healthy.isEnabled).toBe(false)
    for (const key of [`status`, `isReady`, `isLoadingError`] as const) {
      const original = raw[key]
      Reflect.deleteProperty(raw, key)
      expect(() => handle.current()).toThrowError(new RegExp(`raw ${key}`))
      for (const invalid of key === `status`
        ? [undefined, 0]
        : [undefined, 0, ``]) {
        Reflect.set(raw, key, invalid)
        expect(() => handle.current()).toThrowError(new RegExp(`raw ${key}`))
      }
      Reflect.set(raw, key, original)
      expect(handle.current()[key as keyof ConformanceResult]).toBe(original)
    }
  } finally {
    handle.unmount()
  }
})

// These controls supply wrong traces to the same comparison used by the
// shared source-ID and pooled scenarios. They add no production histories.
describe(`settled publication comparison`, () => {
  const rows = [{ id: `current` }]
  const stale = [{ id: `previous` }]
  it.each([
    { name: `settled rows`, values: [rows], expected: rows },
    {
      name: `empty loading turns before settled rows`,
      values: [undefined, [], rows],
      expected: rows,
    },
    {
      name: `a model whose settled result is empty`,
      values: [undefined, []],
      expected: [],
    },
  ])(`accepts $name`, ({ values, expected }) => {
    expectPublishedRows(values, expected)
  })

  it.each([
    { name: `an omitted log`, values: [] },
    { name: `a dropped accessor value`, values: [undefined] },
    { name: `a dropped settled publication`, values: [undefined, []] },
    { name: `stale rows before the settled value`, values: [stale, rows] },
    { name: `stale rows as the settled value`, values: [rows, stale] },
  ])(`rejects $name`, ({ values }) => {
    expect(() => expectPublishedRows(values, rows)).toThrow()
  })
})
