/**
 * This oracle owns TrailBase's promise under the shared eager-reload law
 * through the installed `trailbase` SDK, checked on the Collection before the
 * source result enters and when the reload settles. It owns
 * `src/trailbase.ts#trailBaseCollectionOptions`.
 *
 * ```ts
 * collection.reload() // → the previous rows stay until the new sync run delivers a complete result
 *                     // → then that result's rows and values, with omitted keys deleted
 * ```
 *
 * `eager-reload-oracle.ts` in `packages/db-adapter-conformance` states the
 * law.
 *
 * TrailBase receives the shared complete-result judgment through real SDK list
 * decoding. The hostile receiver drops actual omission deletes at the source
 * sync boundary; it changes no provider rows or expected result.
 */
import { observeEagerReload } from '../../db-adapter-conformance/tests/eager-reload-driver'
import { registerEagerReloadConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { trailBaseSdkReloadAdapter } from './sdk-eager-reload-driver'

registerEagerReloadConformance(
  `adapter.trailbase.eager-reload.sdk`,
  trailBaseSdkReloadAdapter,
  {
    owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
    replacement: `sweep`,
    receive: (history, id, omitSweep) =>
      observeEagerReload(
        {
          open: async (initial, collectionId) => {
            const receiver = await trailBaseSdkReloadAdapter.open(
              initial,
              collectionId,
            )
            if (!omitSweep) return receiver
            const upstream = receiver.options.sync
            return {
              ...receiver,
              options: {
                ...receiver.options,
                sync: {
                  ...upstream,
                  sync: (params) =>
                    upstream.sync({
                      ...params,
                      write: (message) => {
                        if (message.type !== `delete`) params.write(message)
                      },
                    }),
                },
              },
            }
          },
        },
        history,
        id,
      ),
  },
)
