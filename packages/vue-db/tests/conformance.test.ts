/**
 * Vue run of the shared live-query conformance suite: the ordinary
 * scenarios that have not moved into conformance oracles yet. The driver lives
 * in conformance-driver.ts; conformance-oracle.test.ts registers the
 * conformance oracles with the same driver.
 *
 * All registered scenarios must pass; the driver has no whole-test waivers.
 */
import { effectScope, onScopeDispose } from 'vue'
import { describe, expect, it } from 'vitest'
import { runSuite } from '../../db/tests/conformance/suite'
import { makeHandle, runInScope, vueDriver } from './conformance-driver'
import type { ConformanceResult } from '../../db/tests/conformance/contract'

describe(`owned native scope setup`, () => {
  it(`keeps a successful scope alive until explicit disposal`, () => {
    let calls = 0
    const handle = runInScope(() => {
      onScopeDispose(() => {
        calls++
      })
      return 7
    })
    expect(calls).toBe(0)
    handle.scope.stop()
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
        runInScope(() => {
          onScopeDispose(() => {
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

runSuite(vueDriver)
it(`preserves raw result types through the actual driver reader`, () => {
  const raw: Record<string, unknown> = {
    data: [{ id: `a`, value: undefined }],
    state: new Map(),
    status: `disabled`,
    isReady: false,
    isLoadingError: false,
    isCrashed: false,
    isSyncError: false,
    isEnabled: false,
  }
  const scope = effectScope()
  const result = Object.fromEntries(
    Object.keys(raw).map((key) => [
      key,
      {
        get value() {
          return raw[key]
        },
      },
    ]),
  )
  const handle = makeHandle(result, scope)
  try {
    const healthy = handle.current()
    expect(healthy.data).toBe(raw.data)
    expect(healthy.state).toBe(raw.state)
    expect(healthy.isReady).toBe(false)
    expect(healthy.isLoadingError).toBe(false)
    expect(healthy.isEnabled).toBe(false)
    for (const key of [`status`, `isReady`, `isLoadingError`]) {
      const original = raw[key]
      delete raw[key]
      expect(() => handle.current()).toThrowError(new RegExp(`raw ${key}`))
      for (const invalid of key === `status`
        ? [undefined, 0]
        : [undefined, 0, ``]) {
        raw[key] = invalid
        expect(() => handle.current()).toThrowError(new RegExp(`raw ${key}`))
      }
      raw[key] = original
      expect(handle.current()[key as keyof ConformanceResult]).toBe(original)
    }
  } finally {
    handle.unmount()
  }
})
