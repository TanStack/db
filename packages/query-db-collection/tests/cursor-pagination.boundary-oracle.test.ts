// @vitest-environment jsdom
/**
 * # Do browser-facing readers release the right cursor work?
 *
 * This oracle owns the cursor pager's reader and nested-query boundaries,
 * checked on the QueryCollection preload at its settlement and on the reader
 * at its abort settlement. It owns `src/cursor-pagination.ts#createCursorPager`
 * and `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * collection.preload()     // → rejects with an AbortError, when queryClient.cancelQueries cancels the held nested page
 *                          // → fulfills with only replacement rows, when queryClient.refetchQueries replaces it
 * pager.read({}, signal)   // → rejects with the abort reason, when signal aborts; Query's shared transport stays active
 * ```
 *
 * Contract authority: cursor-pagination/README.md, "Contract before
 * implementation," and the exported createCursorPager API. QueryClient
 * cancellation rejects a nested QueryCollection preload. A silent replacement
 * may fulfill it only with replacement rows. Reader abort rejects that reader
 * with its reason and leaves Query's shared transport active. Query's configured
 * retry policy applies to both initial and growth Query fetches.
 *
 * Each generated size from one to four creates two pages, so the held second
 * page is always reachable; size zero cannot enter that history. The independent
 * outcome rules above judge QueryClient and QueryCollection at preload
 * settlement, and the reader at abort settlement. Controlled fetchPage calls
 * supply the held response; these histories do not establish behavior of a
 * changing HTTP endpoint. The window, cache, publication, and manual-write
 * owners check their separate boundaries.
 */
import { createCollection } from '@tanstack/db'
import fc from 'fast-check'
import { describe, vi } from 'vitest'
import { createDeferred } from '../../db/src/deferred.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import { oracleCellId } from '../../db/tests/oracle-config.js'
import { createCursorPager, queryCollectionOptions } from '../src/index.js'
import {
  makeClient,
  rowsFor,
  tick,
} from './cursor-pagination-boundary-support.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'

const fixedSeed = 1_779_013

// The model states the browser boundary outcomes without Query state or pager
// bookkeeping. Each trace records those same public facts before cleanup.
function nestedBoundaryModel(size: number, replace: boolean) {
  return {
    fetchStatus: `idle`,
    outcome: replace,
    ...(replace
      ? { rows: rowsFor(size).map((row) => ({ ...row, version: 1 })) }
      : { status: `error`, errorName: `AbortError` }),
    logged: replace ? 0 : 1,
  }
}

function checkBoundaryTrace(
  trace: ReadonlyArray<Observation>,
  expected: Readonly<Record<string, unknown>>,
): Verdict {
  for (const observation of trace) {
    const verdict = differs(
      observation.checkpoint,
      `cursor fetch boundary`,
      observation.value,
      expected[observation.checkpoint],
    )
    if (verdict) return verdict
  }
  return (
    differs(
      `complete boundary`,
      `cursor fetch boundary`,
      trace.length,
      Object.keys(expected).length,
    ) ?? pass
  )
}

async function finishBoundaryCleanup(
  steps: ReadonlyArray<() => void | Promise<void>>,
  primaryFailure: unknown,
): Promise<void> {
  const cleanupFailures: Array<unknown> = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      cleanupFailures.push(error)
    }
  }
  if (cleanupFailures.length > 0)
    throw new AggregateError(
      cleanupFailures,
      `Cursor boundary cleanup failed`,
      {
        cause: primaryFailure,
      },
    )
}

describe(`cursor Query fetch boundaries`, () => {
  describe.each([false, true])(
    `nested cancellation replacement=%s`,
    (replace) => {
      oracleProperty({
        // One law per replacement setting, each with its own cell id.
        id: oracleCellId(
          `cursor-pagination.nested-cancellation`,
          replace ? `replacement` : `no-replacement`,
        ),
        law: {
          statement: `Canceling nested pages rejects preload; replacing pages fulfills it with replacement rows.`,
          authority: `cursor-pagination/README.md, Contract before implementation; createCursorPager and queryCollectionOptions`,
          limits: `Two controlled pages of one to four rows; no changing HTTP endpoint.`,
        },
        // What this oracle owns: the cursor pager's reader and nested-query boundaries
        // (createCursorPager) and the QueryCollection preload that reads through it
        // (queryCollectionOptions). Its generated properties carry their own checks.
        owns: [
          `src/cursor-pagination.ts#createCursorPager`,
          `src/query.ts#queryCollectionOptions`,
        ],
        histories: {
          arbitrary: fc.integer({ min: 1, max: 4 }),
          runs: 30,
          fixedSeeds: [fixedSeed],
        },
        model: (size) => nestedBoundaryModel(size, replace),
        driver: async (size, observe) => {
          const client = makeClient()
          const rows = rowsFor(size)
          const key = [`resource`, `pages`]
          const entered = createDeferred<void>()
          const release = createDeferred<void>()
          let hold = true
          let version = 0
          const logged = vi.spyOn(console, `error`).mockImplementation(() => {})
          const options = {
            queryClient: client,
            queryKey: key,
            fetchPage: async (cursor: string | undefined) => {
              const page = {
                rows: rows
                  .slice(cursor ? size : 0, cursor ? rows.length : size)
                  .map((row) => ({ ...row, version })),
                nextCursor: cursor ? null : `next`,
              }
              if (cursor && hold) {
                entered.resolve()
                await release.promise
              }
              return page
            },
          }
          await createCursorPager(options).read({ limit: size })
          const collection = createCollection(
            queryCollectionOptions({
              queryClient: client,
              queryKey: [`resource`, `rows`],
              getKey: (row: { id: number; version: number }) => row.id,
              queryFn: () => createCursorPager(options).read({}),
            }),
          )
          const pending = collection.preload().then(
            () => ({ ok: true }),
            (error: unknown) => ({ ok: false, error }),
          )
          let primaryFailure: unknown
          try {
            await entered.promise
            if (replace) {
              hold = false
              version = 1
              await client.refetchQueries({ queryKey: key, exact: true })
            } else await client.cancelQueries({ queryKey: key, exact: true })
            await tick()
            observe(
              `fetchStatus`,
              client.getQueryState([`resource`, `rows`])?.fetchStatus,
            )
            const outcome = await pending
            observe(`outcome`, outcome.ok)
            if (replace)
              observe(
                `rows`,
                [...collection.values()].map(({ id, version: rowVersion }) => ({
                  id,
                  version: rowVersion,
                })),
              )
            else {
              observe(
                `status`,
                client.getQueryState([`resource`, `rows`])?.status,
              )
              if (!outcome.ok && `error` in outcome)
                observe(`errorName`, (outcome.error as Error).name)
            }
            observe(`logged`, logged.mock.calls.length)
          } catch (error) {
            primaryFailure = error
            throw error
          } finally {
            await finishBoundaryCleanup(
              [
                () => logged.mockRestore(),
                () => release.resolve(),
                () => collection.cleanup(),
                () => client.clear(),
              ],
              primaryFailure,
            )
          }
        },
        check: (_size, trace, expected) => checkBoundaryTrace(trace, expected),
      })
    },
  )

  oracleProperty({
    id: `cursor-pagination.reader-abort`,
    law: {
      statement: `A reader abort rejects that reader with its reason and leaves shared Query transport active.`,
      authority: `cursor-pagination/README.md, Contract before implementation; createCursorPager`,
      limits: `Two controlled pages of one to four rows; no changing HTTP endpoint.`,
    },
    owns: [
      `src/cursor-pagination.ts#createCursorPager`,
      `src/query.ts#queryCollectionOptions`,
    ],
    histories: {
      arbitrary: fc.integer({ min: 1, max: 4 }),
      runs: 30,
      fixedSeeds: [fixedSeed],
    },
    model: (size) => ({
      reasonIdentity: true,
      transportAborted: false,
      rows: rowsFor(size).slice(0, size),
    }),
    driver: async (size, observe) => {
      const client = makeClient(),
        rows = rowsFor(size),
        entered = createDeferred<AbortSignal>(),
        release = createDeferred<void>()
      const pager = createCursorPager({
        queryClient: client,
        queryKey: [`abort`],
        fetchPage: async (cursor, signal) => {
          if (cursor) {
            entered.resolve(signal)
            await release.promise
          }
          return {
            rows: rows.slice(cursor ? size : 0, cursor ? rows.length : size),
            nextCursor: cursor ? null : `next`,
          }
        },
      })
      await pager.read({ limit: size })
      const abort = new AbortController(),
        reason = new Error(`reader left`)
      let state: unknown = `pending`
      const pending = pager.read({}, abort.signal).then(
        () => {
          state = `success`
        },
        (error) => {
          state = error
        },
      )
      let primaryFailure: unknown
      try {
        const transport = await entered.promise
        abort.abort(reason)
        await tick()
        observe(`reasonIdentity`, state === reason)
        observe(`transportAborted`, transport.aborted)
        observe(`rows`, await pager.read({ limit: size }))
      } catch (error) {
        primaryFailure = error
        throw error
      } finally {
        await finishBoundaryCleanup(
          [() => release.resolve(), () => pending, () => client.clear()],
          primaryFailure,
        )
      }
    },
    check: (_size, trace, expected) => checkBoundaryTrace(trace, expected),
  })
})
