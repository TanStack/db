/**
 * This oracle owns a Query-backed Collection's promise that its sync run owns
 * its QueryClient mount and cache subscriptions, checked on the preload
 * outcome, the status, the client's mount count and its cache listeners. It
 * owns the factory each caller passes as `owns`: `queryCollectionOptions` for
 * Query and `supabaseCollectionOptions` for Supabase.
 *
 * ```ts
 * await collection.preload() // → 'ready', with one QueryClient mount of its own
 *                            // → rejects with the cause, status 'crashed', no mount or cache listener left, when the query hash callback throws
 * await collection.cleanup() // → its own mount released; a mount the application already holds stays
 * ```
 *
 * A Collection sync run owns its QueryClient mount and cache subscriptions.
 * If synchronous startup fails, preload rejects with the cause and releases
 * those resources. A mount already held by the application survives.
 *
 * Query and Supabase use the same driver and model with different factories.
 * The grammar selects a legal custom query hash callback that either returns
 * a stable key or throws before a query observer acquires transport.
 */
import { QueryClient, hashKey } from '@tanstack/query-core'
import fc from 'fast-check'
import { vi } from 'vitest'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'

interface StartupCollection {
  readonly status: string
  preload: () => Promise<void>
  cleanup: () => Promise<void>
}

export function registerStartupResourceOracle({
  id,
  owns,
  create,
}: {
  id: string
  owns: Array<string>
  create: (client: QueryClient, rowId: number) => StartupCollection
}) {
  oracleProperty({
    id,
    owns,
    law: {
      statement: `A Collection acquires a QueryClient mount for its sync run. A synchronous startup failure rejects preload with its cause and retires the mount and cache subscriptions. Cleanup leaves mounts already held by the application in place.`,
      authority: `Collection sync run lifecycle and crash contract, Query Collection focus and reconnect options, and QueryClient mount/unmount ownership.`,
      limits: `One eager Collection, an optional pre-existing application mount, and a synchronous hash callback failure before provider acquisition.`,
    },
    histories: {
      arbitrary: fc.record({
        failed: fc.boolean(),
        applicationMount: fc.boolean(),
        rowId: fc.integer({ min: 1, max: 100 }),
      }),
      runs: 14,
      fixedSeeds: [2413],
      states: [`hash failure`, `hash failure with application mount`, `ready`],
      constructed: [
        {
          name: `hash failure`,
          enters: [`hash failure`],
          build: (history) => ({ ...history, failed: true }),
        },
        {
          name: `hash failure with application mount`,
          enters: [`hash failure with application mount`],
          build: (history) => ({
            ...history,
            failed: true,
            applicationMount: true,
          }),
        },
        {
          name: `ready`,
          enters: [`ready`],
          build: (history) => ({ ...history, failed: false }),
        },
      ],
    },
    // The application's mount is the baseline. Only a started, live sync
    // run contributes one mount of its own.
    model: ({ failed }) => ({
      startup: {
        outcome: failed ? `original error` : `fulfilled`,
        status: failed ? `crashed` : `ready`,
        extraMounts: failed ? 0 : 1,
        cacheHasListeners: failed ? false : undefined,
      },
      cleanup: {
        status: `cleaned-up`,
        extraMounts: 0,
        cacheHasListeners: false,
      },
    }),
    driver: async ({ failed, applicationMount, rowId }, observe) => {
      const fault = new Error(`Application query hash failed`)
      // Assigned inside the hash callback, which control flow cannot see.
      let hashFailed = false as boolean
      const client = new QueryClient({
        defaultOptions: {
          queries: {
            queryKeyHashFn: (key) => {
              if (!failed) return hashKey(key)
              hashFailed = true
              throw fault
            },
          },
        },
      })
      if (applicationMount) client.mount()
      // Observe the real client's public mount API without intercepting its
      // behavior. The net count tracks any surviving focus and online lease.
      const mount = vi.spyOn(client, `mount`)
      const unmount = vi.spyOn(client, `unmount`)
      const extraMounts = () =>
        mount.mock.calls.length - unmount.mock.calls.length
      const collection = create(client, rowId)
      try {
        const outcome = await collection.preload().then(
          () => `fulfilled`,
          (error: unknown) =>
            error === fault ? `original error` : String(error),
        )
        if (hashFailed) {
          observe(`reach`, `hash failure`)
          if (applicationMount)
            observe(`reach`, `hash failure with application mount`)
        }
        if (collection.status === `ready`) observe(`reach`, `ready`)
        observe(`startup`, {
          outcome,
          status: collection.status,
          extraMounts: extraMounts(),
          cacheHasListeners: failed
            ? client.getQueryCache().hasListeners()
            : undefined,
        })
        await collection.cleanup()
        observe(`cleanup`, {
          status: collection.status,
          extraMounts: extraMounts(),
          cacheHasListeners: client.getQueryCache().hasListeners(),
        })
      } finally {
        try {
          await collection.cleanup()
        } finally {
          // A failed comparison may leave a mount alive. Retire it after both
          // observations so the leak cannot pollute later generated histories.
          const remaining = extraMounts() + Number(applicationMount)
          for (let mountIndex = 0; mountIndex < remaining; mountIndex++)
            client.unmount()
          client.clear()
          mount.mockRestore()
          unmount.mockRestore()
        }
      }
    },
    check: (_history, trace, expected) => {
      for (const cut of [`startup`, `cleanup`] as const) {
        const difference = differs(
          cut,
          `QueryClient startup resource ownership`,
          trace.find(({ checkpoint }) => checkpoint === cut)?.value,
          expected[cut],
        )
        if (difference) return difference
      }
      return pass
    },
  })
}
