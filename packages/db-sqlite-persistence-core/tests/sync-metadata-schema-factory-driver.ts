/** Actual factory/Collection recorder; expected values stay in the oracle. */
import { createCollection } from '@tanstack/db'
import {
  PersistedCollectionDurabilityError,
  persistedCollectionOptions,
} from '../src'
import { absentMarker } from '../../db/tests/sync-metadata-session-oracle'
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import {
  schemaFactoryName,
  schemaFactoryPayload,
} from './sync-metadata-schema-factory-oracle'
import type { PersistedCollectionPersistence, PersistenceAdapter } from '../src'
import type { ApplyCommittedTxResponse, PersistedTx } from '../src/persisted'
import type { SyncConfig } from '@tanstack/db'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import type { SchemaFactoryHistory } from './sync-metadata-schema-factory-oracle'

type Row = { id: number; v: unknown }
type Source = Parameters<SyncConfig<Row, number>[`sync`]>[0]
export type SchemaFactoryHost = {
  persistence: PersistedCollectionPersistence
  catalogue: () => Promise<{
    registry: ReadonlyArray<Record<string, unknown>>
    committed: ReadonlyArray<Record<string, unknown>>
  }>
  close: () => void | Promise<void>
}
export type SchemaFactoryPublicCut = {
  publicRows: Record<string, unknown>
  rowMetadata: Record<string, unknown>
  collectionMetadata: Array<[string, unknown]>
}
export type SchemaFactoryCut = SchemaFactoryPublicCut &
  Partial<Awaited<ReturnType<SchemaFactoryHost[`catalogue`]>>> & {
    snapshot?: Awaited<ReturnType<PersistenceAdapter[`loadResumeSnapshot`]>>
  }
export type SchemaFactoryCaptureFault =
  `wrong-before-failed-after` | `wrong-after-failed-diagnostic`
export type SchemaFactoryRefusalProbe = {
  status: string
  error?: MetadataDiagnosticError
  callsBefore: number
  callsAfter: number
  publicBefore?: SchemaFactoryPublicCut
  publicAfter?: SchemaFactoryPublicCut
  after?: SchemaFactoryCut
}
export type SchemaFactoryResult = {
  executedState: string
  warmed?: SchemaFactoryCut
  before?: SchemaFactoryCut
  after?: SchemaFactoryCut
  originalAfter?: SchemaFactoryPublicCut
  snapshotReply?: Awaited<ReturnType<PersistenceAdapter[`loadResumeSnapshot`]>>
  freshStart?: SchemaFactoryCut
  fresh?: SchemaFactoryCut
  oldStatusBefore?: string
  oldStatusAfter?: string
  originatingRefusal?: SchemaFactoryRefusalProbe
  freshError?: MetadataDiagnosticError
  /** Local receipt class identity, observed before diagnostics cross IPC. */
  freshErrorIsDurability?: boolean
  freshStatusAfter?: string
  freshRefusal?: SchemaFactoryRefusalProbe
  attempted: boolean
  attemptCompleted: boolean
  sourceCalls: Array<{
    checkpoint: string
    collectionId: string
    request: PersistedTx
    response?: ApplyCommittedTxResponse
    error?: MetadataDiagnosticError
  }>
  sourceStarts: Array<{
    runtime: number
    schemaVersion: number
    cursor: unknown
  }>
  directWrites: Array<{
    sourceStartsBefore: number
    before: Awaited<ReturnType<PersistenceAdapter[`loadResumeSnapshot`]>>
    request: PersistedTx
    after: Awaited<ReturnType<PersistenceAdapter[`loadResumeSnapshot`]>>
  }>
  error?: MetadataDiagnosticError
  /** The actual local instanceof observation; wire errors need no prototype. */
  errorIsDurability?: boolean
  diagnostics: Array<{ checkpoint: string; error: MetadataDiagnosticError }>
  cleanupErrors: Array<MetadataDiagnosticError>
  completed: boolean
}

/**
 * Each call creates a separate persisted runtime, retaining the original source
 * callback by closure. Same-schema resolutions cannot accidentally substitute
 * the later callback through a map keyed only by schema version.
 */
export async function recordSchemaFactory(
  h: SchemaFactoryHistory,
  createHost: () => Promise<SchemaFactoryHost>,
  fault?: SchemaFactoryCaptureFault,
): Promise<SchemaFactoryResult> {
  const result: SchemaFactoryResult = {
    executedState: schemaFactoryName(h),
    diagnostics: [],
    cleanupErrors: [],
    completed: false,
    attempted: false,
    attemptCompleted: false,
    sourceCalls: [],
    sourceStarts: [],
    directWrites: [],
  }
  const cleanup: Array<() => void | Promise<void>> = []
  let checkpoint = `factory setup`
  try {
    const host = await createHost()
    cleanup.push(host.close)
    const coordinator = host.persistence.coordinator
    if (!coordinator)
      throw new Error(`the actual factory did not provide its coordinator`)
    const request = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (collectionId, tx, adapter) => {
      const call: SchemaFactoryResult[`sourceCalls`][number] = {
        checkpoint,
        collectionId,
        request: structuredClone(tx),
      }
      result.sourceCalls.push(call)
      try {
        const response = await request.call(
          coordinator,
          collectionId,
          tx,
          adapter,
        )
        call.response = structuredClone(response)
        return response
      } catch (error) {
        call.error = captureMetadataDiagnosticError(error)
        throw error
      }
    }
    cleanup.unshift(() => {
      coordinator.requestApplyCommittedTx = request
    })
    const id = `schema-items`
    const target = { kind: `eager` as const, collectionId: id }
    const currentSchema = h.resolution === `same-schema` ? 1 : 2
    let runtimeCount = 0
    const configure = (schemaVersion: number) => {
      const runtime = runtimeCount++
      let source: Source | undefined
      const options = persistedCollectionOptions<Row, number>({
        id,
        schemaVersion,
        getKey: (row) => row.id,
        persistence: host.persistence,
        sync: {
          sync(actions) {
            source = actions
            result.sourceStarts.push({
              runtime,
              schemaVersion,
              cursor: structuredClone(
                actions.metadata?.collection.get(`cursor`) ?? absentMarker,
              ),
            })
            actions.markReady()
          },
        },
      })
      return {
        options,
        start: async () => {
          const collection = createCollection(options)
          cleanup.unshift(() => collection.cleanup())
          await collection.preload()
          return {
            collection,
            source: () => {
              if (!source)
                throw new Error(
                  `the actual Collection did not start its source`,
                )
              return source
            },
            adapter: options.persistence.adapter,
          }
        },
      }
    }
    const writeSource = async (source: Source, stage: 1 | 2 | 3 | 4 | 5) => {
      const value = schemaFactoryPayload(h, stage)
      source.begin()
      source.truncate()
      source.write({ type: `insert`, value: value.row })
      for (let index = 0; index < h.repeats; index++)
        source.metadata!.row.set(
          value.key,
          index === h.repeats - 1
            ? value.metadata
            : { intermediate: index, stage },
        )
      source.metadata!.collection.set(`cursor`, value.cursor)
      source.metadata!.collection.set(`gc:a`, value.collection)
      await source.commit()
    }
    const observePublic = (
      runtime: Awaited<ReturnType<ReturnType<typeof configure>[`start`]>>,
    ): SchemaFactoryPublicCut => {
      const source = runtime.source()
      const publicRows = Object.fromEntries(
        [1, 2].map((key) => [
          key,
          structuredClone(runtime.collection.base.get(key) ?? absentMarker),
        ]),
      )
      const rowMetadata = Object.fromEntries(
        [1, 2].map((key) => [
          key,
          structuredClone(source.metadata!.row.get(key) ?? absentMarker),
        ]),
      )
      const collectionMetadata = source
        .metadata!.collection.list()
        .map(
          (entry) =>
            [entry.key, structuredClone(entry.value)] as [string, unknown],
        )
        .sort(([a], [b]) => a.localeCompare(b))
      return { publicRows, rowMetadata, collectionMetadata }
    }
    const observe = async (
      runtime: Awaited<ReturnType<ReturnType<typeof configure>[`start`]>>,
      phase:
        | `warmed`
        | `before`
        | `after`
        | `freshStart`
        | `fresh`
        | `refusal suffix`,
      attach?: (cut: SchemaFactoryCut) => void,
    ) => {
      // Publish the captured cut into the result before diagnostic I/O. Each
      // later field is attached only when that independent read succeeds.
      const cut: SchemaFactoryCut = observePublic(runtime)
      if (phase !== `refusal suffix`) result[phase] = cut
      attach?.(cut)
      if (fault === `wrong-after-failed-diagnostic` && phase === `after`)
        cut.rowMetadata[2] = { wrongBeforeDiagnostic: true }
      cut.snapshot = structuredClone(
        await runtime.adapter.loadResumeSnapshot(target),
      )
      if (fault === `wrong-before-failed-after` && phase === `before`)
        cut.snapshot.rows[0]!.metadata = {
          wrongBaselineBeforeLaterFailure: true,
        }
      if (fault && phase === `after`)
        throw new Error(`injected schema catalogue diagnostic failure`)
      Object.assign(cut, structuredClone(await host.catalogue()))
    }
    const writeDirect = async (adapter: PersistenceAdapter, stage: 2 | 3) => {
      const value = schemaFactoryPayload(h, stage)
      // A legal next position comes from the current storage certificate;
      // stale access is judged independently of that allocation detail.
      const position = await (
        stage === 2 ? adapter : current.adapter
      ).loadResumeSnapshot(target)
      const tx: PersistedTx = {
        txId: `factory-stage-${stage}`,
        term: position.latestTerm || 1,
        seq: position.latestSeq + 1,
        rowVersion: position.latestRowVersion + 1,
        truncate: true,
        mutations: [{ type: `insert`, key: value.key, value: value.row }],
        rowMetadataMutations: [
          { type: `set`, key: value.key, value: value.metadata },
        ],
        collectionMetadataMutations: [
          { type: `set`, key: `cursor`, value: value.cursor },
          { type: `set`, key: `gc:a`, value: value.collection },
        ],
      }
      await adapter.applyCommittedTx(target, tx)
      result.directWrites.push({
        sourceStartsBefore: result.sourceStarts.length,
        before: structuredClone(position),
        request: structuredClone(tx),
        after: structuredClone(await adapter.loadResumeSnapshot(target)),
      })
    }
    const probeStoppedRun = async (
      runtime: Awaited<ReturnType<ReturnType<typeof configure>[`start`]>>,
      currentRuntime: Awaited<
        ReturnType<ReturnType<typeof configure>[`start`]>
      >,
      attach: (probe: SchemaFactoryRefusalProbe) => void,
    ) => {
      const probe: SchemaFactoryRefusalProbe = {
        status: runtime.collection.status,
        callsBefore: result.sourceCalls.length,
        callsAfter: result.sourceCalls.length,
      }
      attach(probe)
      probe.publicBefore = observePublic(runtime)
      try {
        await writeSource(runtime.source(), 5)
      } catch (error) {
        probe.error = captureMetadataDiagnosticError(error)
      }
      probe.status = runtime.collection.status
      probe.callsAfter = result.sourceCalls.length
      probe.publicAfter = observePublic(runtime)
      await observe(currentRuntime, `refusal suffix`, (cut) => {
        probe.after = cut
      })
    }
    const original = await configure(1).start()
    checkpoint = `warmed original schema`
    await writeSource(original.source(), 1)
    await observe(original, `warmed`)
    checkpoint = `resolve current schema through the actual factory`
    const configuredCurrent = configure(currentSchema)
    if (h.currentWriter === `direct`)
      await writeDirect(configuredCurrent.options.persistence.adapter, 2)
    const current = await configuredCurrent.start()
    checkpoint = `current-schema baseline`
    if (h.currentWriter === `source`) await writeSource(current.source(), 2)
    await observe(current, `before`)
    result.oldStatusBefore = original.collection.status
    checkpoint = `originating operation settled`
    result.attempted = true
    try {
      if (h.operation === `snapshot`)
        result.snapshotReply = structuredClone(
          await original.adapter.loadResumeSnapshot(target),
        )
      else if (h.operation === `direct-write`)
        await writeDirect(original.adapter, 3)
      else if (h.operation === `source-write`)
        await writeSource(original.source(), 3)
      else {
        original.source().begin()
        await original.source().commit()
      }
    } catch (error) {
      result.error = captureMetadataDiagnosticError(error)
      result.errorIsDurability =
        error instanceof PersistedCollectionDurabilityError
    }
    result.attemptCompleted = true
    result.oldStatusAfter = original.collection.status
    if (h.operation === `source-write` && !result.error)
      result.originalAfter = observePublic(original)
    await observe(current, `after`)
    if (h.operation === `source-write` && result.error) {
      checkpoint = `originating refusal suffix`
      await probeStoppedRun(original, current, (probe) => {
        result.originatingRefusal = probe
      })
    }
    checkpoint = `fresh current-schema startup`
    const fresh = await configure(currentSchema).start()
    await observe(fresh, `freshStart`)
    checkpoint = `fresh current-schema continuation`
    try {
      await writeSource(fresh.source(), 4)
    } catch (error) {
      result.freshError = captureMetadataDiagnosticError(error)
      result.freshErrorIsDurability =
        error instanceof PersistedCollectionDurabilityError
    }
    result.freshStatusAfter = fresh.collection.status
    await observe(fresh, `fresh`)
    if (result.freshError) {
      checkpoint = `fresh refusal suffix`
      await probeStoppedRun(fresh, fresh, (probe) => {
        result.freshRefusal = probe
      })
    }
    result.completed = true
  } catch (error) {
    result.diagnostics.push({
      checkpoint,
      error: captureMetadataDiagnosticError(error),
    })
  } finally {
    for (const release of cleanup) {
      try {
        await release()
      } catch (error) {
        result.cleanupErrors.push(captureMetadataDiagnosticError(error))
      }
    }
  }
  return result
}
