/**
 * This oracle owns the promise that a Collection keeps its originating
 * schema-bound adapter after another Collection resolves the same logical ID,
 * and its stale durable operations cannot change current-schema data, checked
 * on the current-schema rows and on each operation's outcome. Each host that
 * registers it names the production code it owns in its own `owns` list.
 *
 * ```ts
 * a stale Collection reads, writes directly or applies source work after a newer schema resolution // → rejects without changing current-schema data
 * same-schema source work                                                                          // → becomes completely durable, or rejects with the named durability failure and admits no suffix
 * ```
 *
 * Actual-factory histories cross same/new schema with a current source/direct
 * write and a retained descriptor's read/direct/source operation. Removing any
 * axis loses either the stale route, the live stale source, or its same-schema
 * success neighbor. Payload values span -100..100; repeated writes span 1..3.
 * Empty commits use the direct-current baseline to retain a live old source.
 * The reverse mapping rejects unknown operations, fractional/out-of-range
 * payloads and empty commits outside that stated grammar. Constructed builders
 * preserve payload randomness and do not shrink into another lifecycle.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  checkSchemaFactory,
  schemaFactoryName,
  schemaFactoryPremiseFailure,
  schemaFactoryRefusalPermitted,
} from './sync-metadata-schema-factory-oracle'
import type { Observation } from '../../db/tests/oracle-property'
import type { SchemaFactoryHistory } from './sync-metadata-schema-factory-oracle'
import type {
  SchemaFactoryCaptureFault,
  SchemaFactoryResult,
} from './sync-metadata-schema-factory-driver'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

const profiles = ([`same-schema`, `new-schema`] as const).flatMap(
  (resolution) =>
    ([`source`, `direct`] as const).flatMap((currentWriter) =>
      (
        [
          `snapshot`,
          `direct-write`,
          `source-write`,
          ...(currentWriter === `direct` ? [`empty-source` as const] : []),
        ] as const
      ).map((operation) => ({ resolution, currentWriter, operation })),
    ),
)
const arbitrary = fc
  .record({
    profile: fc.noShrink(fc.integer({ min: 0, max: profiles.length - 1 })),
    value: fc.integer({ min: -100, max: 100 }),
    repeats: fc.integer({ min: 1, max: 3 }),
  })
  .map(
    ({ profile, ...payload }) => ({
      ...profiles[profile]!,
      ...payload,
      requiredState: schemaFactoryName({ ...profiles[profile]!, ...payload }),
    }),
    (input) => {
      if (!input || typeof input !== `object`)
        throw new Error(`not a legal schema factory history`)
      const h = input as SchemaFactoryHistory
      const profile = profiles.findIndex(
        (p) =>
          p.operation === h.operation &&
          p.resolution === h.resolution &&
          p.currentWriter === h.currentWriter,
      )
      if (
        profile < 0 ||
        !Number.isInteger(h.value) ||
        h.value < -100 ||
        h.value > 100 ||
        !Number.isInteger(h.repeats) ||
        h.repeats < 1 ||
        h.repeats > 3 ||
        h.requiredState !== schemaFactoryName(h)
      )
        throw new Error(`not a legal schema factory history`)
      return { profile, value: h.value, repeats: h.repeats }
    },
  )
/**
 * The full raw comparison precedes abstraction. Catalogue timestamps and opaque
 * transaction names are not an allocation promise. Rename names injectively
 * across the entire history; preserve every row, metadata value, position and
 * the deciding law/checkpoint. Raw records remain in execution evidence.
 */
export function judgeSchemaFactory(
  history: SchemaFactoryHistory,
  result: SchemaFactoryResult,
) {
  const found = checkSchemaFactory(history, result)
  const copy = structuredClone(result)
  // These raw diagnostics explain a mismatch; no request count or source-start
  // scheduling promise is part of the value/refusal law judged above.
  copy.sourceCalls = []
  copy.sourceStarts = []
  const names = new Map<string, string>()
  for (const cut of [
    copy.warmed,
    copy.before,
    copy.after,
    copy.originatingRefusal?.after,
    copy.freshStart,
    copy.fresh,
    copy.freshRefusal?.after,
  ]) {
    if (!cut) continue
    cut.collectionMetadata.sort(([a], [b]) => a.localeCompare(b))
    if (cut.snapshot) {
      cut.snapshot.rows.sort((a, b) =>
        JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
      )
      cut.snapshot.collectionMetadata.sort((a, b) => a.key.localeCompare(b.key))
    }
    for (const row of cut.registry ?? []) delete row.updated_at
    for (const row of cut.committed ?? []) {
      delete row.applied_at
      if (typeof row.tx_id === `string`) {
        if (!names.has(row.tx_id))
          names.set(row.tx_id, `transaction ${names.size}`)
        row.tx_id = names.get(row.tx_id)!
      }
    }
    if (cut.committed)
      cut.committed = [...cut.committed].sort((a, b) =>
        JSON.stringify([
          a.collection_id,
          a.term,
          a.seq,
          a.row_version,
          a.tx_id,
        ]).localeCompare(
          JSON.stringify([
            b.collection_id,
            b.term,
            b.seq,
            b.row_version,
            b.tx_id,
          ]),
        ),
      )
  }
  copy.snapshotReply?.rows.sort((a, b) =>
    JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
  )
  copy.snapshotReply?.collectionMetadata.sort((a, b) =>
    a.key.localeCompare(b.key),
  )
  for (const write of copy.directWrites) {
    for (const snapshot of [write.before, write.after]) {
      snapshot.rows.sort((a, b) =>
        JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
      )
      snapshot.collectionMetadata.sort((a, b) => a.key.localeCompare(b.key))
    }
    if (!names.has(write.request.txId))
      names.set(write.request.txId, `transaction ${names.size}`)
    write.request.txId = names.get(write.request.txId)!
  }
  return {
    result: copy,
    entered:
      result.completed && !schemaFactoryPremiseFailure(history, result)
        ? [schemaFactoryName(history)]
        : [],
    verdict: found
      ? {
          checkpoint: found.checkpoint,
          law: found.law,
          message: found.law.endsWith(`receiving premise`)
            ? found.message
            : `${found.law} failed at ${found.checkpoint}`,
        }
      : undefined,
  }
}

/** Reorder relations and rename opaque IDs without changing any source fact. */
function representationStutter(result: SchemaFactoryResult) {
  const copy = structuredClone(result)
  const names = new Map<string, string>()
  for (const cut of [
    copy.warmed,
    copy.before,
    copy.after,
    copy.originatingRefusal?.after,
    copy.freshStart,
    copy.fresh,
    copy.freshRefusal?.after,
  ]) {
    if (!cut) continue
    cut.collectionMetadata.reverse()
    cut.snapshot?.rows.reverse()
    cut.snapshot?.collectionMetadata.reverse()
    for (const row of cut.registry ?? [])
      if (typeof row.updated_at === `number`) row.updated_at += 37
    for (const row of cut.committed ?? []) {
      if (typeof row.applied_at === `number`) row.applied_at += 37
      if (typeof row.tx_id === `string`) {
        if (!names.has(row.tx_id))
          names.set(row.tx_id, `renamed ${1000 - names.size}`)
        row.tx_id = names.get(row.tx_id)!
      }
    }
    if (cut.committed)
      cut.committed = [...cut.committed].sort((a, b) =>
        String(a.tx_id).localeCompare(String(b.tx_id)),
      )
  }
  copy.snapshotReply?.rows.reverse()
  copy.snapshotReply?.collectionMetadata.reverse()
  for (const call of copy.sourceCalls) {
    if (names.has(call.request.txId))
      call.request.txId = names.get(call.request.txId)!
  }
  for (const write of copy.directWrites) {
    for (const snapshot of [write.before, write.after]) {
      snapshot.rows.reverse()
      snapshot.collectionMetadata.reverse()
    }
    if (names.has(write.request.txId))
      write.request.txId = names.get(write.request.txId)!
  }
  return copy
}

/** A lawful refusal observation, for checking the permitted alternative. */
function freshRefusalControl(result: SchemaFactoryResult) {
  if (!result.freshStart) throw new Error(`missing refusal control baseline`)
  result.freshError = {
    name: `PersistedCollectionDurabilityError`,
    message: `calibration durability refusal`,
  }
  result.freshErrorIsDurability = true
  result.freshStatusAfter = `crashed`
  result.fresh = structuredClone(result.freshStart)
  result.freshRefusal = {
    status: `crashed`,
    error: { name: `Error`, message: `the source run has stopped` },
    callsBefore: result.sourceCalls.length,
    callsAfter: result.sourceCalls.length,
    publicBefore: structuredClone(result.freshStart),
    publicAfter: structuredClone(result.freshStart),
    after: structuredClone(result.freshStart),
  }
}

export function registerSchemaFactory({
  property,
  owns,
  realHost,
  receive,
}: {
  property: string
  owns: ReadonlyArray<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  receive: (
    h: SchemaFactoryHistory,
    fault?: SchemaFactoryCaptureFault,
  ) => Promise<SchemaFactoryResult>
}) {
  const constructed = profiles.map((profile) => {
    const name = schemaFactoryName({ ...profile, value: 0, repeats: 1 })
    return {
      name,
      enters: [name],
      build: (h: SchemaFactoryHistory) => ({
        ...h,
        ...profile,
        requiredState: name,
      }),
    }
  })
  const received = (trace: ReadonlyArray<Observation>) =>
    trace.find((entry) => entry.checkpoint === `schema factory`)?.value as
      ReturnType<typeof judgeSchemaFactory> | undefined
  const drive =
    (
      mutate?: (result: SchemaFactoryResult) => void,
      fault?: SchemaFactoryCaptureFault,
      transform?: (history: SchemaFactoryHistory) => SchemaFactoryHistory,
    ) =>
    async (
      history: SchemaFactoryHistory,
      observe: (checkpoint: string, value: unknown) => void,
    ) => {
      const receivedHistory = transform ? transform(history) : history
      const result = await receive(receivedHistory, fault)
      console.info(
        `METADATA_SCHEMA_FACTORY_EVIDENCE ${JSON.stringify({ history, receivedHistory, result, fault, verdict: checkSchemaFactory(receivedHistory, result) })}`,
      )
      if (mutate) {
        mutate(result)
        console.info(
          `METADATA_SCHEMA_FACTORY_CALIBRATION ${JSON.stringify({ history, receivedHistory, result, verdict: checkSchemaFactory(receivedHistory, result) })}`,
        )
      }
      const semantic = judgeSchemaFactory(receivedHistory, result)
      if (!semantic.verdict) {
        if (
          result.freshStart &&
          schemaFactoryRefusalPermitted(
            result,
            result.freshStart,
            `fresh current-schema continuation`,
          )
        ) {
          const refusal = structuredClone(result)
          freshRefusalControl(refusal)
          const accepted = !checkSchemaFactory(receivedHistory, refusal)
          console.info(
            `METADATA_SCHEMA_FACTORY_REFUSAL_CONTROL ${JSON.stringify({ history, accepted })}`,
          )
          if (!accepted)
            semantic.verdict = {
              checkpoint: `permitted terminal refusal`,
              law: `certified allocation contradictions permit truthful terminal refusal`,
              message: `a permitted refusal alternative was rejected`,
            }
        }
        const positive = judgeSchemaFactory(
          receivedHistory,
          representationStutter(result),
        )
        console.info(
          `METADATA_SCHEMA_FACTORY_REPRESENTATION_CONTROL ${JSON.stringify({ history, accepted: JSON.stringify(semantic) === JSON.stringify(positive), verdict: positive.verdict })}`,
        )
        if (JSON.stringify(semantic) !== JSON.stringify(positive))
          semantic.verdict = {
            checkpoint: `schema representation`,
            law: `schema observations preserve relation order and opaque-name freedom`,
            message: `permitted catalogue/metadata representation changed the judged history`,
          }
      }
      observe(`schema factory`, semantic)
    }
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id: property,
    owns,
    law: {
      statement: `A Collection retains its originating schema-bound adapter after another Collection resolves the same logical ID. Stale durable operations reject without changing current-schema data. Same-schema source work either becomes completely durable or, at a certified occupied-position contradiction or direct-write allocation uncertainty, rejects with the named durability failure and stops without admitting a suffix. Known-free source work succeeds. Effect-free work retains its existing semantics. Fresh current-schema Collections restore correct values and obey the same receipt law.`,
      authority: `db-sqlite-persistence-core README, Coordinator contract and durability failure contract; RFC1659 invariant 7 as stated in persisted-oracle.test.ts; sqlite-persistence guide, Schema versions and recovery and Errors and limits; AGENTS invariant rule. Accepted warmed stale-descriptor rejection and no automatic V1 rebinding remain unchanged. Row and metadata values reuse SessionModel.`,
      limits: `Eager Collections, one same/new schema resolution, one late operation and one fresh continuation; two keys and bounded scalar/record payloads. Each registered host supplies its actual factory. No OPFS/Electron, cache rotation, expired-claim or provider claim follows from native execution alone.`,
    },
    histories: {
      arbitrary,
      runs: 8,
      fixedSeeds: [2220052],
      constructed,
      states: constructed.map((value) => value.name),
    },
    model: schemaFactoryName,
    driver: drive(),
    check: (_history, trace) => {
      const value = received(trace)
      const found = value
        ? value.verdict
        : {
            checkpoint: `schema factory`,
            message: `missing execution`,
            law: `schema factory receiving premise`,
          }
      return found
        ? violation(found.checkpoint, found.message, found.law)
        : pass
    },
    reached: (_history, trace) => received(trace)?.entered ?? [],
    calibrations: constructed.flatMap((construction, index) => [
      {
        name: `generated construction retains its required profile: ${construction.name}`,
        history: { constructed: construction.name },
        law: `schema factory receiving premise`,
        driver: drive(undefined, undefined, (history) => ({
          ...history,
          operation:
            history.operation === `snapshot` ? `direct-write` : `snapshot`,
        })),
      },
      {
        name: `recorder keeps baseline before actual failed later I/O: ${construction.name}`,
        history: { constructed: construction.name },
        law: `factory resolution preserves authored durable rows and metadata`,
        driver: drive(undefined, `wrong-before-failed-after`),
      },
      ...(profiles[index]!.resolution === `new-schema` ||
      profiles[index]!.operation === `snapshot` ||
      profiles[index]!.operation === `empty-source`
        ? [
            {
              name: `recorder keeps public reads before its actual failed I/O: ${construction.name}`,
              history: { constructed: construction.name },
              law: `stale or effect-free operations preserve current-schema state`,
              driver: drive(undefined, `wrong-after-failed-diagnostic`),
            },
          ]
        : []),
      {
        name: `constructed output retains actual lifecycle: ${construction.name}`,
        history: { constructed: construction.name },
        law: `schema factory receiving premise`,
        driver: drive((result) => {
          result.before = undefined
        }),
      },
      {
        name: `current durable row metadata remains checked: ${construction.name}`,
        history: { constructed: construction.name },
        law: `factory resolution preserves authored durable rows and metadata`,
        driver: drive((result) => {
          result.before!.snapshot!.rows[0]!.metadata = { wrongMetadata: true }
        }),
      },
      {
        name: `wrong baseline precedes failed later capture: ${construction.name}`,
        history: { constructed: construction.name },
        law: `factory resolution preserves authored durable rows and metadata`,
        driver: drive((result) => {
          result.before!.snapshot!.rows[0]!.metadata = { wrongMetadata: true }
          result.after = undefined
          result.completed = false
          result.diagnostics.push({
            checkpoint: `originating operation settled`,
            error: { name: `Error`, message: `later diagnostic read failed` },
          })
        }),
      },
      {
        name: `fresh startup precedes its correct continuation: ${construction.name}`,
        history: { constructed: construction.name },
        law: `current-schema Collections expose correct public rows and metadata`,
        driver: drive((result) => {
          result.freshStart!.publicRows[2] = { wrongFreshStart: true }
        }),
      },
      ...([`position`, `committed facts`] as const).map((field) => ({
        name: `fresh resolution preserves prior ${field}: ${construction.name}`,
        history: { constructed: construction.name },
        law: `fresh current-schema resolution preserves the complete durable baseline`,
        driver: drive((result) => {
          if (field === `position`)
            result.freshStart!.snapshot!.latestRowVersion--
          else {
            const removed = result.freshStart!.committed![0]!.tx_id
            result.freshStart!.committed = result.freshStart!.committed!.filter(
              (row) => row.tx_id !== removed,
            )
            result.fresh!.committed = result.fresh!.committed!.filter(
              (row) => row.tx_id !== removed,
            )
          }
        }),
      })),
      ...([`schema`, `epoch`] as const).map((field) => ({
        name: `fresh resolution retains current ${field}: ${construction.name}`,
        history: { constructed: construction.name },
        law:
          field === `epoch`
            ? `fresh current-schema resolution preserves the complete durable baseline`
            : `fresh current-schema resolution retains its schema and epoch`,
        driver: drive((result) => {
          if (field === `schema`)
            result.freshStart!.registry![0]!.schema_version = -1
          else result.freshStart!.snapshot!.resetEpoch++
        }),
      })),
      ...(profiles[index]!.resolution === `new-schema` ||
      profiles[index]!.operation === `snapshot` ||
      profiles[index]!.operation === `empty-source`
        ? [
            {
              name: `wrong public cut survives its diagnostic failure: ${construction.name}`,
              history: { constructed: construction.name },
              law: `stale or effect-free operations preserve current-schema state`,
              driver: drive((result) => {
                result.after!.rowMetadata[2] = { wrongBeforeDiagnostic: true }
                result.after!.snapshot = undefined
                result.after!.registry = undefined
                result.after!.committed = undefined
                result.completed = false
                result.diagnostics.push({
                  checkpoint: `originating operation settled`,
                  error: {
                    name: `Error`,
                    message: `same-cut diagnostic failed`,
                  },
                })
              }),
            },
            {
              name: `raw catalogue mutation survives projection: ${construction.name}`,
              history: { constructed: construction.name },
              law: `stale or effect-free operations preserve current-schema state`,
              driver: drive((result) => {
                result.after!.registry![0]!.updated_at =
                  Number(result.before!.registry![0]!.updated_at) + 1
              }),
            },
          ]
        : []),
      ...(profiles[index]!.resolution === `same-schema` &&
      profiles[index]!.operation === `snapshot`
        ? [
            {
              name: `originating snapshot reply remains checked: ${construction.name}`,
              history: { constructed: construction.name },
              law: `originating descriptors read the current complete snapshot`,
              driver: drive((result) => {
                result.snapshotReply!.rows[0]!.metadata = { wrongReply: true }
              }),
            },
            ...(profiles[index]!.currentWriter === `source`
              ? ([`identity`, `position`, `missing entry`] as const).map(
                  (fault) => ({
                    name: `fresh successful receipt retains its ${fault}: ${construction.name}`,
                    history: { constructed: construction.name },
                    law: `a successful source receipt certifies its own durable identity and position`,
                    driver: drive((result) => {
                      result.freshError = undefined
                      const call = result.sourceCalls.find(
                        (entry) =>
                          entry.checkpoint ===
                          `fresh current-schema continuation`,
                      )
                      if (!call?.response?.ok)
                        throw new Error(
                          `missing actual fresh receipt for calibration`,
                        )
                      if (fault === `identity`)
                        call.request.txId = `wrong fresh identity`
                      else if (fault === `position`)
                        call.response.latestRowVersion--
                      else
                        result.fresh!.committed =
                          result.fresh!.committed!.filter(
                            (row) => row.tx_id !== call.request.txId,
                          )
                    }),
                  }),
                )
              : []),
          ]
        : []),
      ...(profiles[index]!.resolution === `same-schema` &&
      profiles[index]!.currentWriter === `source` &&
      profiles[index]!.operation === `snapshot`
        ? [
            {
              name: `known-free source work cannot arbitrarily refuse: ${construction.name}`,
              history: { constructed: construction.name },
              law: `known-free coordinator-only source work succeeds`,
              driver: drive(freshRefusalControl),
            },
          ]
        : []),
      ...(profiles[index]!.currentWriter === `direct` &&
      profiles[index]!.operation === `snapshot`
        ? ([`name`, `class`, `status`, `durable`, `suffix`] as const).map(
            (fault) => ({
              name: `a permitted refusal still preserves ${fault}: ${construction.name}`,
              history: { constructed: construction.name },
              law:
                fault === `name` || fault === `class` || fault === `status`
                  ? `durability refusal rejects with its named error and stops without retry`
                  : fault === `durable`
                    ? `refused durable work preserves every prior durable fact`
                    : `a crashed source run admits no suffix`,
              driver: drive((result) => {
                freshRefusalControl(result)
                if (fault === `name`) result.freshError!.name = `Error`
                else if (fault === `class`)
                  result.freshErrorIsDurability = false
                else if (fault === `status`) result.freshStatusAfter = `ready`
                else if (fault === `durable`)
                  result.fresh!.snapshot!.rows[0]!.metadata = {
                    wrongRefusedDurable: true,
                  }
                else result.freshRefusal!.error = undefined
              }),
            }),
          )
        : []),
      ...(profiles[index]!.resolution === `same-schema` &&
      profiles[index]!.operation === `source-write`
        ? [
            {
              name: `originating source receipt requires its public application: ${construction.name}`,
              history: { constructed: construction.name },
              law: `current-schema Collections expose correct public rows and metadata`,
              driver: drive((result) => {
                result.error = undefined
                result.originalAfter ??= {
                  publicRows: {},
                  rowMetadata: {},
                  collectionMetadata: [],
                }
                result.originalAfter.rowMetadata[1] = { wrongSource: true }
              }),
            },
          ]
        : []),
    ]),
  })
}
