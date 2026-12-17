// These ordinary tests calibrate the numeric oracle's error boundary. Actual
// framework objects must escape unchanged; matching Error names remain product
// observations. Shared sequential cleanup must retain every secondary failure.
import { expect, test, vi } from 'vitest'
import * as windowController from '../../src/live-query-window-controller.js'
import { CollectionImpl } from '../../src/collection/index.js'
import {
  OracleCheckpointFailure,
  OracleDataError,
  OracleFailureReport,
  OracleModelError,
  OracleViolation,
} from '../oracle-property.js'
import { runNumericWindowHistory } from './pagination-numeric-support.js'
import type { NumericWindowHistory } from './pagination-model-oracle.js'

const history: NumericWindowHistory = {
  ranks: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  initialOffset: 0,
  initialLimit: null,
  bounds: {},
  controllerOptions: { pageSize: 3 },
}
const factories = [
  ['OracleDataError', () => new OracleDataError('recorder sentinel'), true],
  ['OracleModelError', () => new OracleModelError('model sentinel'), true],
  ['OracleViolation', () => new OracleViolation('violation sentinel'), true],
  [
    'OracleCheckpointFailure',
    () =>
      new OracleCheckpointFailure(
        'source law',
        'source checkpoint',
        new Error('cause'),
      ),
    true,
  ],
  [
    'OracleFailureReport',
    () => {
      const evidence = {
        fingerprint: 'sentinel',
        trace: 'source trace',
        error: new Error('first'),
      }
      return new OracleFailureReport(evidence, evidence, [])
    },
    true,
  ],
  ['ordinary Error', () => new Error('ordinary producer failure'), false],
  [
    'name-spoof Error',
    () =>
      Object.assign(new Error('ordinary named failure'), {
        name: 'OracleDataError',
      }),
    false,
  ],
] as const
for (const checkpoint of [
  'controller initial',
  'controller initial lease',
  'controller expanded',
]) {
  for (const [label, makeError, framework] of factories) {
    test(`${label} at ${checkpoint} retains its failure category`, async () => {
      const error = makeError()
      const trace: Array<{ checkpoint: string; value: unknown }> = []
      let caught: unknown
      let entered = false
      try {
        await runNumericWindowHistory(
          history,
          'controller',
          (current, value) => {
            if (current === checkpoint) {
              entered = true
              throw error
            }
            trace.push({ checkpoint: current, value })
          },
        )
      } catch (failure) {
        caught = failure
      }
      const converted = trace.filter(
        (entry) =>
          entry.checkpoint === 'driver error' ||
          entry.checkpoint === 'cleanup error',
      )
      expect(entered).toBe(true)
      if (framework) expect(caught).toBe(error)
      else {
        expect(caught).toBeUndefined()
        expect(
          converted.some((entry) => entry.checkpoint === 'driver error'),
        ).toBe(true)
      }
    })
  }
}
for (const [label, makeError, framework] of factories) {
  test(`${label} from cleanup retains its failure category and releases peers`, async () => {
    const error = makeError()
    const trace: Array<{ checkpoint: string; value: unknown }> = []
    const original = CollectionImpl.prototype.cleanup
    const cleaned: Array<string> = []
    const spy = vi
      .spyOn(CollectionImpl.prototype, 'cleanup')
      .mockImplementation(async function (this: CollectionImpl<object>) {
        await original.call(this)
        cleaned.push(this.id)
        if (cleaned.length === 1) throw error
      })
    let caught: unknown
    try {
      await runNumericWindowHistory(
        history,
        'controller',
        (checkpoint, value) => {
          trace.push({ checkpoint, value })
        },
      )
    } catch (failure) {
      caught = failure
    } finally {
      spy.mockRestore()
    }
    const converted = trace.filter(
      (entry) => entry.checkpoint === 'cleanup error',
    )
    expect(cleaned.length).toBe(2)
    if (framework) expect(caught).toBe(error)
    else {
      expect(caught).toBeUndefined()
      expect(converted.length).toBe(1)
    }
  })
}

async function captureCleanupFailures(
  primary: unknown,
  failures: ReadonlyArray<unknown>,
) {
  const trace: Array<{ checkpoint: string; value: unknown }> = []
  const attempts: Array<string> = []
  const originalCreate = windowController.createLiveQueryWindowController
  const wrappedCreate: typeof originalCreate = (collection, options) => {
    const controller = originalCreate(collection, options)
    const dispose = controller.dispose
    controller.dispose = () => {
      attempts.push(`controller`)
      dispose.call(controller)
      if (failures[0] !== undefined) throw failures[0]
    }
    return controller
  }
  const factorySpy = vi
    .spyOn(windowController, `createLiveQueryWindowController`)
    .mockImplementation(wrappedCreate)
  const originalCleanup = CollectionImpl.prototype.cleanup
  let collections = 0
  const cleanupSpy = vi
    .spyOn(CollectionImpl.prototype, `cleanup`)
    .mockImplementation(async function (this: CollectionImpl<object>) {
      await originalCleanup.call(this)
      collections++
      attempts.push(collections === 1 ? `live` : `source`)
      if (failures[collections] !== undefined) throw failures[collections]
    })
  let caught: unknown
  try {
    await runNumericWindowHistory(
      history,
      `controller`,
      (checkpoint, value) => {
        if (primary !== undefined && checkpoint === `controller initial`)
          throw primary
        trace.push({ checkpoint, value })
      },
    )
  } catch (error) {
    caught = error
  } finally {
    factorySpy.mockRestore()
    cleanupSpy.mockRestore()
  }
  return { caught, attempts, trace }
}

for (const [label, makePrimary, framework] of factories) {
  if (!framework) continue
  test(`${label} retains its primary identity with all framework cleanup failures`, async () => {
    const primary = makePrimary()
    const failures = [
      new OracleDataError(`controller cleanup`),
      new OracleModelError(`live cleanup`),
      new OracleViolation(`source cleanup`),
    ]
    const result = await captureCleanupFailures(primary, failures)
    expect(result.attempts).toEqual([`controller`, `live`, `source`])
    expect(result.caught).toBeInstanceOf(AggregateError)
    const aggregate = result.caught as AggregateError
    expect(aggregate.cause).toBe(primary)
    expect(aggregate.errors).toHaveLength(4)
    for (const [index, error] of [primary, ...failures].entries())
      expect(aggregate.errors[index]).toBe(error)
    expect(
      result.trace.some((entry) => entry.checkpoint.endsWith(`error`)),
    ).toBe(false)
  })
  test(`${label} retains ordinary and name-spoof secondary cleanup diagnostics`, async () => {
    const primary = makePrimary()
    const result = await captureCleanupFailures(primary, [
      new Error(`controller cleanup`),
      Object.assign(new Error(`live cleanup`), { name: `OracleDataError` }),
      new Error(`source cleanup`),
    ])
    expect(result.attempts).toEqual([`controller`, `live`, `source`])
    expect(result.caught).toBe(primary)
    expect(
      result.trace
        .filter((entry) => entry.checkpoint === `cleanup error`)
        .map((entry) => entry.value),
    ).toEqual([
      { threw: true, error: `other:Error` },
      { threw: true, error: `other:OracleDataError` },
      { threw: true, error: `other:Error` },
    ])
  })
  test(`${label} at the authored-retention recorder still releases every Collection`, async () => {
    const primary = makePrimary()
    const cleaned: Array<string> = []
    const originalCleanup = CollectionImpl.prototype.cleanup
    const spy = vi
      .spyOn(CollectionImpl.prototype, `cleanup`)
      .mockImplementation(async function (this: CollectionImpl<object>) {
        await originalCleanup.call(this)
        cleaned.push(this.id)
      })
    let caught: unknown
    let entered = false
    try {
      await runNumericWindowHistory(
        history,
        `authored builder`,
        (checkpoint) => {
          if (checkpoint === `authored retained`) {
            entered = true
            throw primary
          }
        },
      )
    } catch (error) {
      caught = error
    } finally {
      spy.mockRestore()
    }
    expect(entered).toBe(true)
    expect(caught).toBe(primary)
    expect(cleaned).toHaveLength(2)
  })
  test(`${label} from an awaited receipt escapes with exact identity`, async () => {
    const primary = makePrimary()
    const originalPreload = CollectionImpl.prototype.preload
    let entered = false
    const spy = vi
      .spyOn(CollectionImpl.prototype, `preload`)
      .mockImplementation(async function (this: CollectionImpl<object>) {
        await originalPreload.call(this)
        if (!entered) {
          entered = true
          throw primary
        }
      })
    let caught: unknown
    try {
      await runNumericWindowHistory(history, `controller`, () => {})
    } catch (error) {
      caught = error
    } finally {
      spy.mockRestore()
    }
    expect(entered).toBe(true)
    expect(caught).toBe(primary)
  })
}

test(`all framework cleanup failures retain their exact objects without a primary`, async () => {
  const failures = [
    new OracleDataError(`controller`),
    new OracleModelError(`live`),
    new OracleViolation(`source`),
  ]
  const result = await captureCleanupFailures(undefined, failures)
  expect(result.attempts).toEqual([`controller`, `live`, `source`])
  expect(result.caught).toBeInstanceOf(AggregateError)
  const aggregate = result.caught as AggregateError
  expect(aggregate.errors).toHaveLength(3)
  for (const [index, error] of failures.entries())
    expect(aggregate.errors[index]).toBe(error)
})

test(`an ordinary primary stays observed while framework cleanup failures escape`, async () => {
  const failures = [
    new OracleDataError(`controller`),
    new OracleModelError(`live`),
    new OracleViolation(`source`),
  ]
  const result = await captureCleanupFailures(
    new Error(`product failure`),
    failures,
  )
  expect(result.attempts).toEqual([`controller`, `live`, `source`])
  expect(result.caught).toBeInstanceOf(AggregateError)
  const aggregate = result.caught as AggregateError
  expect(aggregate.errors).toHaveLength(3)
  for (const [index, error] of failures.entries())
    expect(aggregate.errors[index]).toBe(error)
  expect(
    result.trace
      .filter((entry) => entry.checkpoint === `driver error`)
      .map((entry) => entry.value),
  ).toEqual([{ threw: true, error: `other:Error` }])
})

test(`ordinary primary and cleanup failures remain separate product diagnostics`, async () => {
  const result = await captureCleanupFailures(new Error(`product failure`), [
    new Error(`controller`),
    new Error(`live`),
    Object.assign(new Error(`source`), { name: `OracleModelError` }),
  ])
  expect(result.attempts).toEqual([`controller`, `live`, `source`])
  expect(result.caught).toBeUndefined()
  expect(
    result.trace.filter((entry) => entry.checkpoint === `driver error`),
  ).toHaveLength(1)
  expect(
    result.trace
      .filter((entry) => entry.checkpoint === `cleanup error`)
      .map((entry) => entry.value),
  ).toEqual([
    { threw: true, error: `other:Error` },
    { threw: true, error: `other:Error` },
    { threw: true, error: `other:OracleModelError` },
  ])
})
