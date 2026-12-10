// @vitest-environment node
/** Actual registered native/OPFS callbacks must transport completed product
 * observations through directory/context teardown before the shared judgment.
 * Observation corruptions calibrate receiving fidelity, not product behavior.
 */
import { expect, it, vi } from 'vitest'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type { SeedContinuationResult } from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'
import type { ElectricPrefixAuthorityResult } from '../tests/electric-prefix-authority-sdk-driver'
import type { startAdapterChromium } from '../tests/adapter-chromium-host'
// These imports execute the actual registrar callbacks with test registration
// captured above. Vite's fresh page still runs the real SDK and OPFS modules.
import '../tests/electric-resume-authority-sdk-oracle.test'
import './electric-resume-authority-sdk-oracle.browser.test'
import type * as OraclePropertyModule from '../../db/tests/oracle-property'
import type * as AdapterChromiumHostModule from '../tests/adapter-chromium-host'
import type * as FsPromisesModule from 'node:fs/promises'
import type * as SdkHttpModule from '../../electric-db-collection/tests/sdk-http'

type Registration = {
  id: string
  driver: (
    history: unknown,
    observe: (checkpoint: string, value: unknown) => void,
  ) => Promise<unknown>
  model: (history: unknown) => unknown
  check: (
    history: unknown,
    trace: ReadonlyArray<Observation>,
    expected: unknown,
  ) => Verdict
}
const state = vi.hoisted(() => ({
  registrations: new Map<string, Registration>(),
  host: undefined as
    Awaited<ReturnType<typeof startAdapterChromium>> | undefined,
  directoryFault: false,
  recordingFailure: undefined as Error | undefined,
  removed: [] as Array<string>,
}))
vi.mock('../../db/tests/oracle-property', async (original) => ({
  ...(await original<typeof OraclePropertyModule>()),
  oracleProperty: (options: Registration) => {
    state.registrations.set(options.id, options)
  },
}))
vi.mock('../tests/adapter-chromium-host', async (original) => {
  const actual =
    await original<typeof AdapterChromiumHostModule>()
  return {
    ...actual,
    startAdapterChromium: async (
      ...args: Parameters<typeof actual.startAdapterChromium>
    ) => {
      state.host = await actual.startAdapterChromium(...args)
      return state.host
    },
  }
})
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FsPromisesModule>()
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await actual.rm(...args)
      const path = String(args[0])
      if (
        state.directoryFault &&
        /electric-(seed-continuation|prefix-authority)-/.test(path)
      ) {
        state.removed.push(path)
        throw new Error(`after actual directory removal`)
      }
    },
  }
})
vi.mock('../../electric-db-collection/tests/sdk-http', async (original) => {
  const actual =
    await original<
      typeof SdkHttpModule
    >()
  return {
    ...actual,
    controlledHttp: () => {
      const http = actual.controlledHttp()
      return {
        ...http,
        take: (...args: Parameters<typeof http.take>) =>
          state.recordingFailure
            ? Promise.reject(state.recordingFailure)
            : http.take(...args),
      }
    },
  }
})

const seedHistory = {
  timing: `before-restore`,
  seed: `none`,
  a: 2,
  b: 3,
  seedDifference: 1,
  change: 2,
}
const prefixHistory = {
  loss: `present-after-reinsert`,
  key: `k`,
  value: 2,
  olderEdges: 0,
}
function assertFidelity(
  registration: Registration,
  history: unknown,
  trace: ReadonlyArray<Observation>,
  diagnostics: ReadonlyArray<string>,
) {
  const result = trace[0]!.value as
    SeedContinuationResult | ElectricPrefixAuthorityResult
  expect(result.cleanupErrors).toEqual(
    expect.arrayContaining(
      diagnostics.map((text) => expect.stringContaining(text)),
    ),
  )
  const clean = trace.map((entry) => ({
    ...entry,
    value: { ...(entry.value as object), cleanupErrors: [] },
  }))
  expect(
    registration.check(history, clean, registration.model(history)).kind,
  ).toBe(`pass`)
  expect(() =>
    registration.check(history, trace, registration.model(history)),
  ).toThrow(`Oracle receiving failed`)
  const wrong = trace.map((entry) => ({
    ...entry,
    value:
      `after` in result
        ? { ...result, after: { ...result.after, token: `wrong successor` } }
        : {
            ...result,
            source: {
              ...result.source,
              publications: [{ exposed: [], subscriber: [], changes: [] }],
            },
          },
  }))
  const wrongClean = wrong.map((entry) => ({
    ...entry,
    value: { ...entry.value, cleanupErrors: [] },
  }))
  const primary = registration.check(
    history,
    wrongClean,
    registration.model(history),
  )
  expect(primary.kind).toBe(`violation`)
  const verdict = registration.check(
    history,
    wrong,
    registration.model(history),
  )
  expect(verdict).toMatchObject(primary)
  expect(verdict.kind === `violation` && verdict.cause).toBeInstanceOf(
    AggregateError,
  )
  if (verdict.kind === `violation`) {
    const aggregate = verdict.cause as AggregateError
    expect(
      aggregate.errors.map((error: Error) => error.message).join(` `),
    ).toEqual(expect.stringContaining(diagnostics[0]!))
  }
}
it.each([`seed-continuation`, `prefix-authority`] as const)(
  `retains %s observations in the registered native callback after directory removal rejects`,
  async (kind) => {
    const registration = state.registrations.get(
      `browser.electric-${kind}-sdk`,
    )!
    const history = kind === `seed-continuation` ? seedHistory : prefixHistory
    const trace: Array<Observation> = []
    const before = state.removed.length
    state.directoryFault = true
    try {
      await registration.driver(history, (checkpoint, value) => {
        trace.push({ checkpoint, value })
      })
    } finally {
      state.directoryFault = false
    }
    expect(state.removed.length).toBe(before + 1)
    assertFidelity(registration, history, trace, [
      `after actual directory removal`,
    ])
  },
  120_000,
)
it.each([`seed-continuation`, `prefix-authority`] as const)(
  `retains %s observations in the registered OPFS callback after real page/context failures`,
  async (kind) => {
    const registration = state.registrations.get(
      `browser.electric-${kind}-sdk.opfs`,
    )!
    const history = kind === `seed-continuation` ? seedHistory : prefixHistory
    const browser = state.host!.page.context().browser()!
    const newContext = browser.newContext.bind(browser)
    let closed = 0
    browser.newContext = async (options) => {
      const context = await newContext(options)
      const close = context.close.bind(context)
      context.close = async () => {
        const page = context.pages()[0]!
        const error = page.waitForEvent(`pageerror`)
        await page.evaluate(() => {
          setTimeout(() => {
            throw new Error(`after completed OPFS page observation`)
          }, 0)
        })
        await error
        await close()
        closed++
        throw new Error(`after actual OPFS context close`)
      }
      return context
    }
    const trace: Array<Observation> = []
    try {
      await registration.driver(history, (checkpoint, value) => {
        trace.push({ checkpoint, value })
      })
    } finally {
      browser.newContext = newContext
    }
    expect(closed).toBe(1)
    assertFidelity(registration, history, trace, [
      `after actual OPFS context close`,
      `after completed OPFS page observation`,
    ])
  },
  120_000,
)

it.each([`seed-continuation`, `prefix-authority`] as const)(
  `keeps %s recording failure primary in the registered native callback`,
  async (kind) => {
    const registration = state.registrations.get(
      `browser.electric-${kind}-sdk`,
    )!
    const primary = new Error(`original native record failure`)
    const before = state.removed.length
    state.directoryFault = true
    state.recordingFailure = primary
    let caught: unknown
    try {
      await registration.driver(
        kind === `seed-continuation` ? seedHistory : prefixHistory,
        () => {
          throw new Error(`failed recording published a result`)
        },
      )
    } catch (error) {
      caught = error
    } finally {
      state.directoryFault = false
      state.recordingFailure = undefined
    }
    expect(state.removed.length).toBe(before + 1)
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).cause).toBe(primary)
    expect((caught as AggregateError).errors).toContain(primary)
    expect(
      (caught as AggregateError).errors.some(
        (error: Error) => error.message === `after actual directory removal`,
      ),
    ).toBe(true)
  },
  120_000,
)
it.each([`seed-continuation`, `prefix-authority`] as const)(
  `keeps %s recording failure primary in the registered OPFS callback`,
  async (kind) => {
    const registration = state.registrations.get(
      `browser.electric-${kind}-sdk.opfs`,
    )!
    const browser = state.host!.page.context().browser()!
    const newContext = browser.newContext.bind(browser)
    const primary = new Error(`original OPFS record failure`)
    const secondary = new Error(`after failed-history context close`)
    let closed = 0
    browser.newContext = async (options) => {
      const context = await newContext(options)
      const newPage = context.newPage.bind(context)
      context.newPage = async () => {
        const page = await newPage()
        page.evaluate = () => Promise.reject(primary)
        return page
      }
      const close = context.close.bind(context)
      context.close = async () => {
        await close()
        closed++
        throw secondary
      }
      return context
    }
    let caught: unknown
    try {
      await registration.driver(
        kind === `seed-continuation` ? seedHistory : prefixHistory,
        () => {
          throw new Error(`failed recording published a result`)
        },
      )
    } catch (error) {
      caught = error
    } finally {
      browser.newContext = newContext
    }
    expect(closed).toBe(1)
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).cause).toBe(primary)
    expect((caught as AggregateError).errors).toEqual([primary, secondary])
  },
  120_000,
)
