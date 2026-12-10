import {
  mockSyncCollectionOptions,
  mockSyncCollectionOptionsNoInitialState,
} from '../utils'
import { makeErrorSource } from './error-source'
import { makeLaggingSource } from './lagging-source'
import { makeSyncSource } from './sync-source'
import type { Collection } from '@tanstack/db'
import type {
  DeferredSourceHandle,
  LiveQueryDriver,
  SourceHandle,
} from './contract'

/**
 * The source Collections every conformance driver hands to the shared laws,
 * built from the adapter's own `createCollection` and
 * `createLiveQueryCollection` so their instances stay in the adapter's
 * `@tanstack/db` realm (contract.ts). One counter numbers every Collection ID
 * under `prefix`, as each driver numbered its own before.
 */
export function conformanceSources(
  prefix: string,
  createCollection: (options: any) => Collection<any, any, any>,
  createLiveQueryCollection: (options: any) => Collection<any, any, any>,
): Pick<
  LiveQueryDriver,
  | `makeSource`
  | `makeDeferredSource`
  | `makeLaggingSource`
  | `makeSyncSource`
  | `makePrecreated`
  | `makeErrorSource`
> {
  let sequence = 0
  const writer =
    <T extends { id: string }>(collection: any) =>
    (type: `insert` | `update` | `delete`, value: T) => {
      collection.utils.begin()
      collection.utils.write({ type, value })
      collection.utils.commit()
    }
  const mutators = <T extends { id: string }>(collection: any) => {
    const write = writer<T>(collection)
    return {
      insert: (row: T) => write(`insert`, row),
      update: (row: T) => write(`update`, row),
      remove: (row: T) => write(`delete`, row),
    }
  }
  return {
    makeSource: <T extends { id: string }>(
      initialData: ReadonlyArray<T>,
      collectionId?: string,
      options?: { rowUpdateMode?: `full` },
    ): SourceHandle<T> => {
      const collection = createCollection(
        mockSyncCollectionOptions<T>({
          id: collectionId ?? `${prefix}-${sequence++}`,
          getKey: (r) => r.id,
          initialData: [...initialData],
          rowUpdateMode: options?.rowUpdateMode,
        }),
      )
      return { collection, ...mutators<T>(collection) }
    },
    makeDeferredSource: <
      T extends { id: string },
    >(): DeferredSourceHandle<T> => {
      const collection = createCollection(
        mockSyncCollectionOptionsNoInitialState<T>({
          id: `${prefix}-${sequence++}`,
          getKey: (r) => r.id,
        }),
      )
      // Start sync so the sync fn binds utils and the collection sits in
      // `loading` (NoInitialState never calls markReady on its own).
      collection.startSyncImmediate()
      return {
        collection,
        ...mutators<T>(collection),
        emit: (rows) => {
          collection.utils.begin()
          rows.forEach((value) =>
            collection.utils.write({ type: `insert`, value }),
          )
          collection.utils.commit()
        },
        markReady: () => collection.utils.markReady(),
      }
    },
    makeLaggingSource: <T extends { id: string }>() =>
      makeLaggingSource<T>(createCollection, `${prefix}-lagging-${sequence++}`),
    makeSyncSource: <T extends { id: string }>(data: ReadonlyArray<T>) =>
      makeSyncSource<T>(
        createCollection,
        `${prefix}-health-${sequence++}`,
        data,
      ),
    makePrecreated: (build, opts) => ({
      collection: createLiveQueryCollection({
        query: build as any,
        startSync: opts?.startSync ?? true,
        gcTime: opts?.gcTime,
      }),
    }),
    makeErrorSource: (kind) =>
      makeErrorSource(createCollection, `${prefix}-err-${sequence++}`, kind),
  }
}
