import { BasicIndex, DbClient, collectionOptions } from '../src/index.js'
import {
  initialRows,
  truncateHydrationInputs,
  truncateHydrationState,
} from './db-client-hydration-authority-model-oracle.js'
import type { SyncConfig } from '../src/index.js'
import type {
  Metadata,
  ObservedRow,
  Row,
  TruncateHydrationHistory,
} from './db-client-hydration-authority-model-oracle.js'

/** Read the row data fields without Collection virtual props. */
export function rowData(row: Row): Row {
  return { id: row.id, name: row.name, seeded: row.seeded }
}

export function observedRows(rows: Iterable<Row>): Array<Row> {
  return [...rows]
    .map(rowData)
    .sort((left, right) => left.id.localeCompare(right.id))
}

/** Read row data and metadata through the public DbClient snapshot. */
export function dehydratedRows(
  client: DbClient,
  collectionId: string,
): Array<ObservedRow> {
  const chunk = client
    .dehydrate()
    .collections.find((item) => item.collectionId === collectionId)
  return (chunk?.rows ?? [])
    .map((row) => ({
      id: String(row.key),
      row: rowData(row.value as Row),
      metadata: row.metadata as Metadata | undefined,
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

type SyncActions = Parameters<SyncConfig<Row, string>[`sync`]>[0]

export async function driveTruncateHydration(
  history: TruncateHydrationHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { fail, seed, replacement } = truncateHydrationInputs(history)
  const client = new DbClient()
  let sync!: SyncActions
  const descriptor = collectionOptions<Row, string>({
    id: `accepted-truncate-hydration-authority`,
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: history.rowUpdateMode,
      sync: (actions) => {
        sync = actions
        actions.markReady()
      },
    },
  })
  const collection = client.collection(descriptor, {
    initialData: initialRows.map(({ value }) => value),
  })
  const seedMetadataPresent = () =>
    seed.metadata !== undefined &&
    (sync.metadata!.row.get(seed.value.id) as Metadata | undefined)?.source ===
      seed.metadata.source
  const submitSeed = (cut: TruncateHydrationHistory[`cut`]) => {
    client.applyCollectionChunk({
      collectionId: descriptor.id,
      rows: [{ key: seed.value.id, ...seed }],
    })
    observe(
      `hydration seed submitted`,
      truncateHydrationState({
        cut,
        seedKey: history.seedKey,
      }),
    )
    observe(`seed metadata visible during submission`, seedMetadataPresent())
  }
  const truncate = () => {
    sync.begin()
    sync.truncate()
    for (const { value, metadata } of replacement)
      sync.write({ type: `insert`, value, metadata })
    return sync.commit()
  }
  const fault = new Error(`replacement comparator failed`)
  let stop: (() => void) | undefined
  let callbackFailure: { error: unknown } | undefined
  const receive = (action: () => void) => {
    try {
      action()
    } catch (error) {
      callbackFailure ??= { error }
    }
  }
  let actionFailure: { error: unknown } | undefined
  try {
    await collection.preload()
    if (fail) {
      collection.createIndex((row) => row.name, {
        indexType: BasicIndex,
        options: {
          compareFn(left: string, right: string) {
            if (
              left.startsWith(`replacement`) ||
              right.startsWith(`replacement`)
            ) {
              observe(`replacement comparator invoked`, true)
              throw fault
            }
            return left.localeCompare(right)
          },
        },
      })
    }
    if (history.cut === `raw truncate` || fail) {
      stop = collection.on(`truncate`, () =>
        receive(() => {
          observe(`base seen in raw truncate`, [...collection.base.keys()])
          submitSeed(
            fail ? `raw truncate before index failure` : `raw truncate`,
          )
        }),
      )
      let failure: { error: unknown } | undefined
      try {
        await truncate()
      } catch (error) {
        failure = { error }
      }
      if (callbackFailure) throw callbackFailure.error
      if (failure && failure.error !== fault) throw failure.error
      observe(
        `replacement failed with comparator error`,
        failure?.error === fault,
      )
    } else {
      observe(`base seen in raw truncate`, null)
      observe(`replacement failed with comparator error`, false)
      if (history.cut === `change callback after acceptance`) {
        let truncated: ReturnType<SyncActions[`commit`]> | undefined
        const subscription = collection.subscribeChanges(
          (changes) => {
            if (!changes.some(({ key }) => key === `trigger`)) return
            receive(() => {
              truncated = truncate()
              submitSeed(`change callback after acceptance`)
            })
          },
          { includeInitialState: false },
        )
        stop = () => subscription.unsubscribe()
        sync.begin()
        sync.write({
          type: `insert`,
          value: { id: `trigger`, name: `trigger` },
        })
        await sync.commit()
        await truncated
        if (callbackFailure) throw callbackFailure.error
      } else {
        await truncate()
        submitSeed(`after application`)
      }
    }
    observe(`seed metadata after replacement verdict`, seedMetadataPresent())
    observe(
      `dehydration after replacement verdict`,
      dehydratedRows(client, descriptor.id),
    )
  } catch (error) {
    actionFailure = { error }
  }

  // A failed listener disposal must not prevent DbClient cleanup or replace
  // the error that first interrupted the history.
  const failures = actionFailure ? [actionFailure.error] : []
  try {
    stop?.()
  } catch (error) {
    failures.push(error)
  }
  try {
    await client.cleanup()
  } catch (error) {
    failures.push(error)
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(failures, `Hydration authority history failed`, {
      cause: failures[0],
    })
}
