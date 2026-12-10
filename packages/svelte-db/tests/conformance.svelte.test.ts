/**
 * Svelte run of the shared live-query conformance suite: the ordinary
 * scenarios that have not moved into conformance oracles yet. The driver lives
 * in conformance-driver.svelte.ts; conformance-oracle.svelte.test.ts registers
 * the conformance oracles with the same driver.
 *
 * All registered scenarios must pass; the driver has no whole-test waivers.
 */
import { expect, it } from 'vitest'
import { runSuite } from '../../db/tests/conformance/suite'
import { makeHandle, svelteDriver } from './conformance-driver.svelte'
import type { ConformanceResult } from '../../db/tests/conformance/contract'

runSuite(svelteDriver)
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
  const handle = makeHandle(
    () => raw,
    () => {},
  )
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
