/** Test-only subjects challenge the shared recorder and receiving boundary. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

type Edit = { suffix: string; from: string; to: string }
export const retirementPrefixCases = (
  [`before premise`, `before reaction`, `after reaction`] as const
).flatMap((stage) =>
  ([`correct`, `wrong initial`, `wrong return`, `wrong premise`] as const).map(
    (data) => ({
      name: `prefix ${stage}: ${data}` as const,
      stage,
      data,
      expectedCheckpoint:
        data === `wrong initial`
          ? `before retirement`
          : stage === `before premise`
            ? undefined
            : data === `wrong return`
              ? `retirement flush returns`
              : data === `wrong premise`
                ? `retirement premise`
                : undefined,
    }),
  ),
)
export const retirementBoundaryVariants = [
  `stock`,
  `delayed rows`,
  `late failed callback`,
  `late failed promise callback`,
  `late failed nested promise callback`,
  `post capture failure`,
  `wrong return + post capture failure`,
  `cleanup callback`,
  `diagnostic only`,
  `omitted throw`,
  `unconditional throw`,
  `combined layout`,
  `standalone layout before`,
  `standalone layout after`,
  ...retirementPrefixCases.map(({ name }) => name),
] as const
export type RetirementBoundaryVariant =
  (typeof retirementBoundaryVariants)[number] | `mapping`

export async function buildRetirementBoundaryVariant(
  variant: RetirementBoundaryVariant,
  format: `esm` | `iife`,
  mappingIndex = 0,
): Promise<string> {
  const edits: Array<Edit> = []
  const adapter = (from: string, to: string) =>
    edits.push({ suffix: `/bucket-facade-adapter.ts`, from, to })
  const changes = (from: string, to: string) =>
    edits.push({ suffix: `/collection/changes.ts`, from, to })
  const guard =
    'entry.collection.status !== `crashed` &&\n      !entry.collection._state.acceptedSyncedEntries().next().done'
  if (variant === `delayed rows`)
    changes(
      'subscription.emitEvents(publication.changes)',
      'queueMicrotask(() => subscription.emitEvents(publication.changes))',
    )
  if (variant === `cleanup callback`)
    edits.push({
      suffix: `/bucket-facade-retirement-invariant-oracle.ts`,
      from: 'cleanups.push(() => subscription.unsubscribe())',
      to: 'cleanups.push(() => { if (bucket === `healthy-0`) facade._changes.emitEvents([], false, true); subscription.unsubscribe() })',
    })
  if (variant.startsWith(`late failed`)) {
    const emit =
      'this.entries.get(`children`)?.get(`healthy-0`)?.collection._changes.emitEvents([], false, true)'
    const reaction =
      variant === `late failed callback`
        ? `queueMicrotask(() => ${emit})`
        : variant === `late failed promise callback`
          ? `Promise.resolve().then(() => queueMicrotask(() => ${emit}))`
          : `Promise.resolve().then(() => Promise.resolve().then(() => ${emit}))`
    adapter(
      '// The originating facade and its failure still own the crash cause.\n      }\n      throw error',
      '// The originating facade and its failure still own the crash cause.\n      }\n      ' +
        reaction +
        '\n      throw error',
    )
  }
  if (variant.endsWith(`post capture failure`))
    edits.push({
      suffix: `/bucket-facade-retirement-invariant-oracle.ts`,
      from: 'captureResult(`retirement reactions settled`)',
      to: 'throw new Error(`post capture interrupted`)',
    })
  if (variant === `wrong return + post capture failure`)
    edits.push({
      suffix: `/bucket-facade-retirement-invariant-oracle.ts`,
      from: 'captureResult(`retirement flush returns`)',
      to: 'outcome = retraction === `omitted` ? { kind: `returned` } : { kind: `threw`, diagnostic: `wrong recorded outcome` }; captureResult(`retirement flush returns`)',
    })
  if (variant === `diagnostic only`)
    adapter(
      'Bucket facade retired with rows the graph did not retract',
      'A projected row remains at retirement (diagnostic alternative)',
    )
  if (variant === `omitted throw`) adapter(guard, 'false && ' + guard)
  if (variant === `unconditional throw`)
    adapter(guard, 'entry.collection.status !== `crashed`')
  if (variant === `mapping`)
    adapter(
      'this.restore(snapshot)\n    } finally',
      'this.restore(snapshot)\n      this.entries.get(`children`)?.delete(`healthy-' +
        mappingIndex +
        '`)\n    } finally',
    )
  if (
    variant === `combined layout` ||
    variant.startsWith(`standalone layout`)
  ) {
    adapter(
      'sync.write({ type: `delete`, key })\n      return',
      'sync.write({ type: `delete`, key })\n      if (hasOrderBy) sync.collection._markLayoutChange()\n      return',
    )
  }
  if (variant.startsWith(`standalone layout`)) {
    const calls =
      variant === `standalone layout before`
        ? 'this.publishEvents([], true); this.publishEvents(rawEvents, false)'
        : 'this.publishEvents(rawEvents, false); this.publishEvents([], true)'
    changes(
      '    if (rawEvents.length === 0 && !layoutChanged) {',
      '    if (rawEvents.length > 0 && layoutChanged) { ' +
        calls +
        '; return }\n    if (rawEvents.length === 0 && !layoutChanged) {',
    )
  }
  const prefix = retirementPrefixCases.find(({ name }) => name === variant)
  if (prefix) {
    if (prefix.data === `wrong initial`)
      adapter(
        'row: { ...resolved, $key: key },',
        'row: { ...resolved, $key: key, v: (resolved as { v: number }).v + 1 },',
      )
    if (prefix.data === `wrong return`)
      edits.push({
        suffix: `/bucket-facade-retirement-invariant-oracle.ts`,
        from: 'captureResult(`retirement flush returns`)',
        to: 'outcome = { kind: `wrong recorded outcome` }; captureResult(`retirement flush returns`)',
      })
    if (prefix.data === `wrong premise`)
      edits.push({
        suffix: `/bucket-facade-retirement-invariant-oracle.ts`,
        from: 'healthyWrites: healthyRows.filter(({ bucket }) =>',
        to: 'healthyWrites: [].filter(({ bucket }) =>',
      })
    const interrupted = 'throw new Error(`prefix recording interrupted`)'
    const from =
      prefix.stage === `before premise`
        ? 'capture(`before retirement`, snapshot())'
        : prefix.stage === `before reaction`
          ? 'await afterRetirementReactions()'
          : 'captureResult(`retirement reactions settled`)'
    const to =
      prefix.stage === `before reaction`
        ? interrupted
        : `${from}; ${interrupted}`
    edits.push({
      suffix: `/bucket-facade-retirement-invariant-oracle.ts`,
      from,
      to,
    })
  }
  const result = await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          './bucket-facade-retirement-invariant-oracle.ts',
          import.meta.url,
        ),
      ),
    ],
    bundle: true,
    write: false,
    platform: format === `esm` ? `node` : `browser`,
    format,
    ...(format === `iife` ? { globalName: `RetirementBoundary` } : {}),
    target: `es2022`,
    alias: {
      '@tanstack/db-ivm': fileURLToPath(
        new URL('../../../db-ivm/src/index.ts', import.meta.url),
      ),
    },
    define: { 'process.env.NODE_ENV': JSON.stringify(`test`) },
    logLevel: `silent`,
    plugins: [
      {
        name: `retirement-boundary-control`,
        setup(builder) {
          builder.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
            const selected = edits.filter(({ suffix }) => path.endsWith(suffix))
            if (selected.length === 0) return undefined
            let source = await readFile(path, `utf8`)
            for (const { from, to } of selected) {
              if (source.split(from).length !== 2)
                throw new Error(
                  `Nonunique boundary control: ${variant}: ${from}`,
                )
              source = source.replace(from, to)
            }
            return { contents: source, loader: `ts` }
          })
        },
      },
    ],
  })
  return result.outputFiles[0]!.text
}
