// @vitest-environment node
/**
 * These are harness fault controls, not Electric product histories. Each case
 * enters an actual receiving driver's failure/cleanup path with a marked
 * comparison error. Cleanup must close its acquired page and must keep an
 * unrelated teardown error outside semantic-only attribution.
 */
import { expect, it, vi } from 'vitest'
import {
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../../db/tests/oracle-assertion-adapter'
import { runElectricCoveredDeletion } from '../e2e/electric-peer-deletion-driver'
import { runInterleavedElectricPublication } from '../e2e/electric-interleaved-delivery-driver'
import {
  runElectricSourcePrefix,
  sourcePrefixCells,
} from '../e2e/electric-source-prefix-driver'
import type { BrowserContext, Page } from '@playwright/test'

const clients = vi.hoisted(() => ({
  connect: vi.fn<() => Promise<void>>(),
  query: vi.fn<(sql: string) => Promise<{ rows: Array<unknown> }>>(),
  end: vi.fn<() => Promise<void>>(),
}))
vi.mock('../../db-collection-e2e/support/global-setup', () => ({
  makePgClient: () => clients,
}))

const receivers = [
  {
    name: `peer deletion`,
    snapshotsOnFailure: true,
    run: (context: BrowserContext) =>
      runElectricCoveredDeletion(context, `http://receiving.test`, {
        schedule: `peer deletion before a covered partial callback`,
      }),
  },
  {
    name: `source prefix`,
    snapshotsOnFailure: true,
    run: (context: BrowserContext) =>
      runElectricSourcePrefix(
        context,
        `http://receiving.test`,
        sourcePrefixCells[0]!,
      ),
  },
  {
    name: `interleaved publication`,
    snapshotsOnFailure: false,
    run: (context: BrowserContext) =>
      runInterleavedElectricPublication(
        context,
        `http://receiving.test`,
        `http://provider.test`,
        { schedule: `coalesced stale` },
      ),
  },
]

for (const receiver of receivers) {
  it.each([`none`, `probe`, `close`, `pg end`, `probe and close`] as const)(
    `${receiver.name} preserves comparison attribution and releases pages when %s fails`,
    async (failure) => {
      const primary = new Error(`original comparison`)
      const probeError = new Error(`cleanup probe failed`)
      const closeError = new Error(`page close failed`)
      const endError = new Error(`pg end failed`)
      const order: Array<string> = []
      let closed = false
      let evaluated = 0
      clients.connect.mockReset().mockResolvedValue()
      clients.query.mockReset().mockImplementation(async (sql) => {
        if (sql.startsWith(`DROP`)) order.push(`table drop`)
        return { rows: [] }
      })
      clients.end.mockReset().mockImplementation(async () => {
        order.push(`pg end`)
        if (failure === `pg end`) throw endError
      })
      const page = {
        isClosed: () => closed,
        on: () => {},
        goto: async () => rejectAt(`authored receiving comparison`, primary),
        evaluate: async () => {
          // The source-prefix and deletion drivers take one diagnostic
          // snapshot before teardown. That successful observation is not an
          // additional failure and must not change semantic attribution.
          if (receiver.snapshotsOnFailure && evaluated++ === 0)
            return { rows: [`diagnostic snapshot`] }
          order.push(`cleanup probe`)
          if (failure === `probe` || failure === `probe and close`)
            throw probeError
          return []
        },
        close: async () => {
          order.push(`page close`)
          closed = true
          if (failure === `close` || failure === `probe and close`)
            throw closeError
        },
      } as unknown as Page
      const context = {
        newPage: async () => page,
      } as unknown as BrowserContext
      const plan = {}
      const observations: Array<{ checkpoint: string; value: unknown }> = []
      let thrown: unknown
      try {
        await recordAssertionJudgment(
          `receiving failure fidelity`,
          plan,
          (checkpoint, value) => observations.push({ checkpoint, value }),
          async () => {
            await receiver.run(context)
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(order).toContain(`page close`)
      expect(order.indexOf(`page close`)).toBeLessThan(
        order.indexOf(`table drop`),
      )
      expect(order.at(-1)).toBe(`pg end`)
      if (failure === `none`) {
        expect(thrown).toBeUndefined()
        const verdict = recordedAssertionJudgment(plan, observations)
        expect(verdict.kind).toBe(`violation`)
        if (verdict.kind === `violation`) {
          expect(verdict.checkpoint).toBe(`authored receiving comparison`)
          expect(verdict.cause).toBe(primary)
        }
      } else {
        expect(thrown).toBeInstanceOf(AggregateError)
        const aggregate = thrown as AggregateError
        expect(aggregate.cause).toBe(primary)
        const leaves = (error: unknown): Array<unknown> =>
          error instanceof AggregateError
            ? error.errors.flatMap(leaves)
            : [error]
        const errors = leaves(aggregate)
        expect(errors).toContain(primary)
        if (failure === `probe` || failure === `probe and close`)
          expect(errors).toContain(probeError)
        if (failure === `close` || failure === `probe and close`)
          expect(errors).toContain(closeError)
        if (failure === `pg end`) expect(errors).toContain(endError)
      }
    },
  )
}
