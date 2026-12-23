/**
 * Ordinary Solid examples that stay beside the shared conformance oracles.
 * The driver lives in conformance-driver.tsx; conformance-oracle.test.tsx
 * registers every conformance oracle with it.
 */
import { onCleanup } from 'solid-js'
import { describe, expect, it } from 'vitest'
import { expectPublishedRows } from '../../db/tests/conformance/publication-laws-oracle'
import { inRoot, makeHandle } from './conformance-driver'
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
