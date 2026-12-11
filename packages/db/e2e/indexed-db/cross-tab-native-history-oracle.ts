/**
 * Authored same-origin histories compare both public snapshots, raw events, and
 * Collection status at each completed operation. The shared cross-tab model
 * derives allowed whole publications from authored rows. Reload checks retained
 * evidence at the old document and durable rows in its replacement.
 */
import fc from 'fast-check'
import {
  apply,
  assertNativeObservation,
  assertPublicationHistory,
  assertSnapshot,
  assertStatuses,
} from '../../tests/indexed-db/cross-tab-oracle'
import { retainedDocument } from './browser-evidence-oracle'
import { awaitRestore, observe, open } from './cross-tab-support'
import type { BrowserContext } from '@playwright/test'
import type { BrowserEvidence } from './browser'
import type { Change, OracleRow } from '../../tests/indexed-db/cross-tab-oracle'

export type NativeStep = {
  kind: 'write' | 'clear' | 'import' | 'parallel' | 'reload'
  tab: number
  value: number
  optional: boolean
}
export const nativeHistory = fc.array(
  fc.record({
    kind: fc.constantFrom(
      'write' as const,
      'clear' as const,
      'import' as const,
      'parallel' as const,
      'reload' as const,
    ),
    tab: fc.integer({ min: 0, max: 1 }),
    value: fc.integer({ min: -2, max: 2 }),
    optional: fc.boolean(),
  }),
  { maxLength: 8 },
)

export async function nativeHistoryRun(
  context: BrowserContext,
  events: Array<BrowserEvidence>,
  database: string,
  steps: Array<NativeStep>,
  reach: Set<string>,
) {
  const pages = [
    await open(context, database, 'a'),
    await open(context, database, 'b'),
  ]
  reach.add('native pages')
  let expected: Array<OracleRow> = []
  for (const [index, step] of steps.entries()) {
    const tab = step.tab
    if (step.kind === 'reload') {
      const receipt = await pages[tab]!.evaluate(() =>
        window.crossTab!.flushEvidence(),
      )
      retainedDocument(events, receipt)
      await pages[tab]!.reload()
      await awaitRestore(pages[tab]!)
      retainedDocument(events, receipt)
      // The replacement document starts empty, so its whole restore trace and
      // status sequence are checked here; the next step's baseline starts
      // after them and cannot see a wrong restore event.
      const restored = await observe(pages[tab]!)
      assertSnapshot(restored.rows, expected, 'generated reload restore')
      assertStatuses(
        restored.statuses,
        ['idle', 'loading', 'ready'],
        'generated reload restore',
      )
      assertPublicationHistory(
        [],
        restored.publications,
        expected.length > 0
          ? [{ rows: expected, deletes: [], replace: false }]
          : [],
        'generated reload restore',
      )
      continue
    }
    const before = await Promise.all(pages.map(observe))
    const rows = [0, 1].map((owner) => ({
      id: `${owner}:${index}`,
      name: `value ${step.value}`,
      ...(step.optional ? { optional: step.value } : {}),
    }))
    const changes: Array<Change> =
      step.kind === 'parallel'
        ? rows.map((row) => ({ rows: [row], deletes: [], replace: false }))
        : [
            {
              rows: step.kind === 'clear' ? [] : [rows[tab]!],
              deletes: [],
              replace: step.kind === 'clear' || step.kind === 'import',
            },
          ]
    if (step.kind === 'parallel')
      await Promise.all(
        pages.map((page, owner) =>
          page.evaluate((row) => window.crossTab!.write(row), rows[owner]!),
        ),
      )
    else if (step.kind === 'clear')
      await pages[tab]!.evaluate(() => window.crossTab!.clear())
    else if (step.kind === 'import')
      await pages[tab]!.evaluate(
        (items) => window.crossTab!.import(items),
        rows,
      )
    else
      await pages[tab]!.evaluate(
        (row) => window.crossTab!.write(row),
        rows[tab]!,
      )
    if (step.kind === 'import') changes[0]!.rows = rows
    const written = await Promise.all(pages.map(observe))
    for (const owner of [0, 1]) {
      const count =
        before[owner]!.callbacks.completed +
        written[1 - owner]!.callbacks.posts -
        before[1 - owner]!.callbacks.posts
      await pages[owner]!.waitForFunction(
        (target) => window.crossTab!.observe().callbacks.completed >= target,
        count,
      )
    }
    const next = changes.reduce(apply, expected)
    for (const owner of [0, 1]) {
      const actual = await observe(pages[owner]!)
      assertSnapshot(actual.rows, next, `native generated ${index}`)
      assertStatuses(
        actual.statuses,
        ['idle', 'loading', 'ready'],
        `native generated ${index}`,
      )
      assertPublicationHistory(
        expected,
        actual.publications.slice(before[owner]!.publications.length),
        changes,
        `native generated ${index}`,
      )
      assertNativeObservation(
        actual.failures,
        [],
        `native generated ${index} failures`,
      )
    }
    expected = next
  }
}
