import { expect, it, vi } from 'vitest'
import './sqlite-resume-snapshot-oracle.test'
import { runSeedContinuation } from './source-progress-seed-continuation-driver'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type {
  PrefixAuthorityHistory,
  PrefixAuthorityResult,
} from './source-prefix-authority-oracle'
import type * as VitestModule from 'vitest'
import type * as OracleConfigModule from '../../db/tests/oracle-config'
import type * as OraclePropertyModule from '../../db/tests/oracle-property'

type Registration = {
  id: string
  driver: (
    history: PrefixAuthorityHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ) => Promise<unknown>
  model: (history: PrefixAuthorityHistory) => unknown
  check: (
    history: PrefixAuthorityHistory,
    trace: ReadonlyArray<Observation>,
    expected: unknown,
  ) => Verdict
}
vi.mock('vitest', async (original) => ({
  ...(await original<typeof VitestModule>()),
  describe: (_name: string, body: () => void) => body(),
}))
const registrations = vi.hoisted(() => new Map<string, Registration>())
vi.mock('../../db/tests/oracle-config', async (original) => ({
  ...(await original<typeof OracleConfigModule>()),
  oracleProperty: (options: Registration) => {
    registrations.set(options.id, options)
  },
}))
vi.mock('../../db/tests/oracle-property', async (original) => ({
  ...(await original<typeof OraclePropertyModule>()),
  oracleProperty: (options: Registration) => {
    registrations.set(options.id, options)
  },
}))

it(`retains the actual prefix proof before a real SQLite close failure`, async () => {
  const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)
  const close = DatabaseSync.prototype.close
  const marker = `after actual prefix database close`
  const spy = vi
    .spyOn(DatabaseSync.prototype, `close`)
    .mockImplementation(function (this: InstanceType<typeof DatabaseSync>) {
      close.call(this)
      throw new Error(marker)
    })
  try {
    const registration = registrations.get(
      `sqlite-resume.source-prefix-authority`,
    )!
    const history: PrefixAuthorityHistory = {
      loss: `present-after-reinsert`,
      key: `k`,
      value: 2,
      olderEdges: 0,
    }
    const trace: Array<Observation> = []
    await registration.driver(history, (checkpoint, value) => {
      trace.push({ checkpoint, value })
    })
    expect(
      (trace[0]!.value as PrefixAuthorityResult).cleanupErrors?.join(` `),
    ).toContain(marker)
    const clean = trace.map((entry) => ({
      ...entry,
      value: { ...(entry.value as PrefixAuthorityResult), cleanupErrors: [] },
    }))
    expect(
      registration.check(history, clean, registration.model(history)).kind,
    ).toBe(`pass`)
    expect(() =>
      registration.check(history, trace, registration.model(history)),
    ).toThrow(`Oracle receiving failed`)
    const wrong = trace.map((entry) => ({
      ...entry,
      value: { ...(entry.value as PrefixAuthorityResult), proof: true },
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
    expect(primary).toMatchObject({
      kind: `violation`,
      checkpoint: `source-prefix proof return`,
      law: `source-prefix omission authority`,
    })
    const verdict = registration.check(
      history,
      wrong,
      registration.model(history),
    )
    expect(verdict).toMatchObject(primary)
    expect(verdict.kind === `violation` && verdict.cause).toBeInstanceOf(
      AggregateError,
    )
  } finally {
    spy.mockRestore()
  }
})

it.each([`prefix`, `seed`] as const)(
  `keeps the core %s body failure primary when real close also fails`,
  async (kind) => {
    const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)
    const primary = new Error(`original core recording failure`)
    const secondary = new Error(`after actual failed-history database close`)
    const close = DatabaseSync.prototype.close
    const execution = vi
      .spyOn(DatabaseSync.prototype, `exec`)
      .mockImplementation(() => {
        throw primary
      })
    let closed = 0
    const closing = vi
      .spyOn(DatabaseSync.prototype, `close`)
      .mockImplementation(function (this: InstanceType<typeof DatabaseSync>) {
        close.call(this)
        closed++
        throw secondary
      })
    let caught: unknown
    try {
      if (kind === `prefix`)
        await registrations
          .get(`sqlite-resume.source-prefix-authority`)!
          .driver(
            {
              loss: `present-after-reinsert`,
              key: `k`,
              value: 2,
              olderEdges: 0,
            },
            () => {
              throw new Error(`failed recording published a result`)
            },
          )
      else
        await runSeedContinuation({
          timing: `before-restore`,
          seed: `none`,
          a: 2,
          b: 3,
          seedDifference: 1,
          change: 2,
        })
    } catch (error) {
      caught = error
    } finally {
      execution.mockRestore()
      closing.mockRestore()
    }
    expect(closed).toBe(1)
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).cause).toBe(primary)
    expect((caught as AggregateError).errors).toEqual([primary, secondary])
  },
)
