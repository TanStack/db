/**
 * Public error sites keep their frozen development text and their published
 * code line in production and hosts without process. Site 266 reaches that
 * contract through root and facade createIndex(), which reject an index that
 * lacks private preparation. The diagnostic is owed at the synchronous call.
 *
 * ```ts
 * root.createIndex(row => row.value, { indexType: Unsupported })
 * // → CollectionConfigurationError with full text in development
 * // → CollectionConfigurationError with code 266 in production or no process
 * ```
 *
 * The frozen catalog and the production-error owner's documented format are
 * the model. No expected message comes from a production formatter. The
 * finite grammar crosses build mode, public receiver and absent/partial
 * private preparation. A real browser supplies the absent-process receiver.
 * Node's controlled receiver temporarily hides process during synchronous
 * diagnostic capture and restores its exact descriptor before observation or
 * cleanup. The runtime observation records the
 * actual environment beside the public thrown value, including wrong throws
 * and returns. Stack text and unrelated error fields are outside this law.
 */
import {
  BaseIndex,
  BasicIndex,
  CollectionConfigurationError,
  createCollection,
  createLiveQueryCollection,
  eq,
  include,
  localOnlyCollectionOptions,
} from '../src/index.js'
import frozenSites from './fixtures/error-site-messages.json' with { type: 'json' }
import { retainOracleCleanupObservation } from './oracle-cleanup.js'
import type { Observation, Verdict } from './oracle-property.js'

export const errorDocsUrl = `https://tanstack.com/db/latest/docs/errors`
export type ErrorRuntimeMode = `development` | `production` | `no-process`

// This is the existing fixture model, shared with the Effect diagnostic
// receiver. A no-process host receives the same documented coded line.
export function modelErrorSiteMessage(
  mode: ErrorRuntimeMode,
  code: number,
): string {
  const catalog: Record<string, { template: string }> = frozenSites
  return mode === `development`
    ? catalog[code]!.template
    : `TanStack DB error ${code}: ${errorDocsUrl}#error-${code}`
}

export type IndexDiagnosticHistory = {
  mode: ErrorRuntimeMode
  owner: `root` | `facade`
  preparation: `none` | `fork` | `install`
}

export const indexDiagnosticLaw = `A createIndex rejection for missing private preparation keeps its configuration error class and the frozen diagnostic for the runtime mode.`

export const indexDiagnosticHistories = (
  [`development`, `production`, `no-process`] as const
).flatMap((mode) =>
  ([`root`, `facade`] as const).flatMap((owner) =>
    ([`none`, `fork`, `install`] as const).map((preparation) => ({
      mode,
      owner,
      preparation,
    })),
  ),
)

export const indexDiagnosticLabel = (history: IndexDiagnosticHistory): string =>
  `${history.mode} ${history.owner} ${history.preparation} preparation`

export function modelIndexDiagnostic(history: IndexDiagnosticHistory) {
  return {
    kind: `threw`,
    configured: true,
    name: `CollectionConfigurationError`,
    message: modelErrorSiteMessage(history.mode, 266),
  }
}

// The runtime input is an instrument premise. A missing/wrong premise cannot
// establish the product law. Once it matches, compare the public rejection.
export function checkIndexDiagnostic(
  history: IndexDiagnosticHistory,
  trace: ReadonlyArray<Observation>,
  expected = modelIndexDiagnostic(history),
): Verdict {
  const mode = trace.find(
    ({ checkpoint }) => checkpoint === `runtime mode`,
  )?.value
  if (mode !== history.mode)
    return {
      kind: `violation`,
      checkpoint: `runtime mode`,
      law: indexDiagnosticLaw,
      difference: `the runtime did not supply the requested environment`,
      values: { actual: mode, expected: history.mode },
    }
  const actual = trace.find(
    ({ checkpoint }) => checkpoint === `createIndex rejection`,
  )?.value
  return JSON.stringify(actual) === JSON.stringify(expected)
    ? { kind: `pass` }
    : {
        kind: `violation`,
        checkpoint: `createIndex rejection`,
        law: indexDiagnosticLaw,
        difference: `the public diagnostic differs from its frozen runtime form`,
        values: { actual, expected },
      }
}

/** Reach names the actual runtime and completed public call, not a case tag. */
export function reachedIndexDiagnostic(
  history: IndexDiagnosticHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  return trace.some(
    ({ checkpoint, value }) =>
      checkpoint === `runtime mode` && value === history.mode,
  ) && trace.some(({ checkpoint }) => checkpoint === `createIndex rejection`)
    ? [indexDiagnosticLabel(history)]
    : []
}

/**
 * A BasicIndex subclass supplies ordinary storage but deliberately leaves
 * neither, or only one, private preparation hook. This reaches the existing
 * public admission condition without invoking the private error factory.
 * Root and facade use the same source rows and the real includes receiver.
 */
export async function receiveIndexDiagnostic(
  history: IndexDiagnosticHistory,
  atRuntime: (record: () => void) => void = (record) => record(),
): Promise<{
  trace: Array<Observation>
  cleanupErrors?: ReadonlyArray<string>
}> {
  const trace: Array<Observation> = []
  const rows = createCollection(
    localOnlyCollectionOptions({
      getKey: (row: { id: number; value: number; parentId: number }) => row.id,
      initialData: [
        { id: 1, value: 7, parentId: 0 },
        { id: 2, value: 11, parentId: 1 },
      ],
    }),
  )
  const root = createLiveQueryCollection({
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ row: rows })
        .where(({ row }) => eq(row.id, 1))
        .select(({ row }) => ({
          id: row.id,
          value: row.value,
          children: include(
            q
              .from({ child: rows })
              .where(({ child }) => eq(child.parentId, row.id))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  return retainOracleCleanupObservation(async () => {
    await root.preload()
    class Unsupported extends BasicIndex<number> {}
    for (const [hook, retained] of [
      [`forkForPublication`, `fork`],
      [`installPublicationDraft`, `install`],
    ] as const)
      Object.defineProperty(
        Unsupported.prototype,
        hook,
        Object.getOwnPropertyDescriptor(
          history.preparation === retained
            ? BasicIndex.prototype
            : BaseIndex.prototype,
          hook,
        )!,
      )
    const target = history.owner === `root` ? root : root.get(1)!.children
    atRuntime(() => {
      trace.push({
        checkpoint: `runtime mode`,
        value:
          typeof process === `undefined` ? `no-process` : process.env.NODE_ENV,
      })
      try {
        target.createIndex((row) => row.value, { indexType: Unsupported })
        trace.push({
          checkpoint: `createIndex rejection`,
          value: { kind: `returned` },
        })
      } catch (error) {
        trace.push({
          checkpoint: `createIndex rejection`,
          value: {
            kind: `threw`,
            configured: error instanceof CollectionConfigurationError,
            name: error instanceof Error ? error.name : null,
            message: error instanceof Error ? error.message : null,
          },
        })
      }
    })
    return { trace, cleanupErrors: [] as Array<string> }
  }, [() => root.cleanup(), () => rows.cleanup()])
}
