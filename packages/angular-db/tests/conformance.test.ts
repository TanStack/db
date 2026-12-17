/**
 * Angular run of the shared live-query conformance suite: the ordinary
 * scenarios that have not moved into conformance oracles yet. The driver lives
 * in conformance-driver.ts; conformance-oracle.test.ts registers the
 * conformance oracles with the same driver.
 *
 * All registered scenarios must pass; the driver has no whole-test waivers.
 */
import { Component, DestroyRef, inject, input } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { createCollection, gt } from '@tanstack/db'
import { describe, expect, it } from 'vitest'
import { mockSyncCollectionOptions } from '../../db/tests/utils'
import { injectLiveQuery } from '../src/index'
import { runSuite } from '../../db/tests/conformance/suite'
import {
  angularDriver,
  inCtx,
  installAngularTestBed,
  makeHandle,
  settle,
} from './conformance-driver'
import type { ConformanceResult } from '../../db/tests/conformance/contract'

installAngularTestBed()

describe(`owned native scope setup`, () => {
  it(`keeps a successful scope alive until explicit disposal`, () => {
    let calls = 0
    const handle = inCtx(() => {
      inject(DestroyRef).onDestroy(() => {
        calls++
      })
      return 7
    })
    expect(calls).toBe(0)
    handle.destroy()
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
        inCtx(() => {
          inject(DestroyRef).onDestroy(() => {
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

runSuite(angularDriver)

it(`reports a disabled query as ready before effects run`, () => {
  const mounted = inCtx(() => injectLiveQuery(() => null))
  try {
    expect(mounted.result.status()).toBe(`disabled`)
    expect(mounted.result.isReady()).toBe(true)
  } finally {
    mounted.destroy()
  }
})

/**
 * Angular component boundary: required inputs are assigned after field
 * initialization. A reactive live-query option may read an input when Angular
 * first runs effects, but construction must not read it before `setInput`.
 * The model is a full filter of two fixed source rows at each input value.
 * This checks rendered public data after change detection, not every possible
 * framework scheduling cut or the shared query model's other laws.
 */
it(`waits for required inputs before evaluating a reactive live query`, async () => {
  const source = createCollection(
    mockSyncCollectionOptions<{ id: string; age: number }>({
      id: `angular-required-input-query`,
      getKey: (row) => row.id,
      initialData: [
        { id: `a`, age: 20 },
        { id: `b`, age: 40 },
      ],
    }),
  )

  @Component({
    inputs: [{ name: `minAge`, required: true }],
    template: `{{ live.data().length }}`,
  })
  class RequiredInputQuery {
    minAge = input.required<number>()
    live = injectLiveQuery({
      params: () => ({ minAge: this.minAge() }),
      query: ({ params, q }) =>
        q
          .from({ person: source })
          .where(({ person }) => gt(person.age, params.minAge))
          .select(({ person }) => ({ id: person.id, age: person.age })),
    })
  }

  // This suite uses Angular's JIT test environment, which does not infer the
  // signal-input flag from `input.required()`. Supply the same input metadata
  // that Angular's AOT compiler emits; TestBed still constructs the component,
  // assigns the input, runs its effects, and renders the public result.
  const definition = (
    RequiredInputQuery as unknown as {
      ɵcmp: { inputs: { minAge: [string, number, null] } }
    }
  ).ɵcmp
  definition.inputs.minAge = [`minAge`, 1, null]

  const fixture = TestBed.createComponent(RequiredInputQuery)
  try {
    fixture.componentRef.setInput(`minAge`, 30)
    fixture.detectChanges()
    await settle()
    fixture.detectChanges()
    expect(fixture.nativeElement.textContent.trim()).toBe(`1`)
    expect(fixture.componentInstance.live.data().map((row) => row.id)).toEqual([
      `b`,
    ])

    fixture.componentRef.setInput(`minAge`, 10)
    fixture.detectChanges()
    await settle()
    fixture.detectChanges()
    expect(fixture.nativeElement.textContent.trim()).toBe(`2`)
    expect(fixture.componentInstance.live.data().map((row) => row.id)).toEqual([
      `a`,
      `b`,
    ])
  } finally {
    fixture.destroy()
  }
})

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
    health: undefined,
  }
  const result = Object.fromEntries(
    Object.keys(raw).map((key) => [key, () => raw[key]]),
  )
  const handle = makeHandle(result, () => {})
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
