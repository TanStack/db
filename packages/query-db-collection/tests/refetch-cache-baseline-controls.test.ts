/** Supplemental checker representations for the existing authored-order prefix
 * law. Both use the real driver and shared model/check. The first omits optional
 * leading-tie work and its row, representing a conforming first-page-only
 * implementation. The second explicitly acquires the unlimited tie before
 * corrupting its owed row. These calibrate the checker, not production. */
import { IR } from '@tanstack/db'
import { expect, test } from 'vitest'
import { CacheAccount } from './refetch-ordered-prefix-baseline-oracle'
import { startRun } from './refetch-ordered-prefix-driver-oracle'
import type { LoadSubsetOptions } from '@tanstack/db'
import type {
  Case,
  Item,
  Scenario,
} from './refetch-ordered-prefix-driver-oracle'

for (const acquiredTie of [false, true]) {
  test(
    acquiredTie
      ? 'acquired full tie still owes later tuple member'
      : 'first-page tuple prefix permits only its exact row',
    async () => {
      const plan: Case = {
        scenario: {
          encoding: 'cursor',
          functionKey: false,
          terms: 2,
          orderKey: 'rank',
          pageCap: undefined,
          limit: 1,
          offset: 0,
        },
        initial: [
          { id: 0, rank: 2, marked: true },
          { id: 1, rank: 2, marked: false },
        ],
        history: [],
      }
      class Account extends CacheAccount {
        override acquire(options: LoadSubsetOptions): void {
          if (acquiredTie || options.where === undefined) super.acquire(options)
        }
        override read(
          options: LoadSubsetOptions,
          backend: ReadonlyMap<number, Item>,
          encoding: Scenario['encoding'],
        ): void {
          if (acquiredTie || options.where === undefined)
            super.read(options, backend, encoding)
        }
      }
      const account = new Account(plan.scenario)
      const run = await startRun(plan, account)
      const controller = new AbortController()
      let tie: LoadSubsetOptions | undefined
      let primary: unknown
      const cleanup: Array<unknown> = []
      try {
        if (acquiredTie) {
          tie = {
            where: new IR.Func<boolean>('eq', [
              new IR.PropRef(['rank']),
              new IR.Value(2),
            ]),
            signal: controller.signal,
          }
          await run.loadExactSubset(tie)
        }
        account.appliedSourceCheckpoint(false, 'tuple control applied')
        expect(account.projected.has(1)).toBe(acquiredTie)
        const source = run.loadedRows
        run.loadedRows = () => {
          const rows = new Map(source())
          rows.delete(1)
          return rows
        }
        if (acquiredTie)
          expect(() => account.check(run, 'tuple control')).toThrow(
            /cached source fidelity tuple control/,
          )
        else account.check(run, 'tuple control')
      } catch (error) {
        primary = error
      }
      if (tie) {
        try {
          run.unloadExactSubset(tie)
        } catch (error) {
          cleanup.push(error)
        }
        controller.abort()
      }
      cleanup.push(...(await run.cleanup()))
      if (primary !== undefined) {
        if (cleanup.length)
          throw new AggregateError(
            [primary, ...cleanup],
            'tuple control and cleanup failed',
            { cause: primary },
          )
        throw primary
      }
      if (cleanup.length)
        throw new AggregateError(cleanup, 'tuple control cleanup failed')
    },
    60000,
  )
}
