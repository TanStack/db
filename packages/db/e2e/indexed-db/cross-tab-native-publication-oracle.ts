/**
 * A native read or accepted write reaches Collection state through the
 * IndexedDB adapter's sync commit. Authored rows specify the visible history
 * and a fresh restore independently of any event delivered by the adapter.
 * These placement histories retain the original public snapshots and cuts.
 */
import { expect } from '@playwright/test'
import {
  assertNativeObservation,
  assertPublicationHistory,
  assertSnapshot,
  assertStatuses,
} from '../../tests/indexed-db/cross-tab-oracle'
import { retainedDocument } from './browser-evidence-oracle'
import { observe, open } from './cross-tab-support'
import type { BrowserContext } from '@playwright/test'
import type { BrowserEvidence } from './browser'

export async function nativeWholeRowOmission(
  context: BrowserContext,
  events: Array<BrowserEvidence>,
  database: string,
): Promise<void> {
  const writer = await open(context, database, 'writer')
  const before = { id: 0, name: 'before', optional: 7 }
  const after = { id: 0, name: 'after' }
  await writer.evaluate((row) => window.crossTab!.write(row), before)
  const receiver = await open(context, database, 'receiver')
  const initial = await observe(receiver)
  await writer.evaluate(() => window.crossTab!.armWriteBarrier())
  await writer.evaluate((row) => window.crossTab!.omit(row), after)
  await receiver.waitForFunction(
    () => window.crossTab!.observe().callbacks.started === 2,
  )
  const pending = await observe(receiver)
  expect(pending.callbacks.completed).toBe(0)
  expect(pending.reads.filter((status) => status === 'pending')).toHaveLength(2)
  await writer.evaluate(() => window.crossTab!.releaseBarrier())
  await receiver.waitForFunction(
    () => window.crossTab!.observe().callbacks.completed === 2,
  )
  const received = await observe(receiver)
  assertNativeObservation(
    received.syncWrites.slice(initial.syncWrites.length),
    ['update'],
    'native omission write kind',
  )
  assertNativeObservation(
    received.truncates,
    initial.truncates,
    'native omission truncate count',
  )
  assertSnapshot(received.rows, [after], 'native omission')
  assertPublicationHistory(
    [before],
    received.publications.slice(initial.publications.length),
    [{ rows: [after], deletes: [], replace: false }],
    'native omission',
  )
  retainedDocument(
    events,
    await receiver.evaluate(() => window.crossTab!.flushEvidence()),
  )
}

export async function nativeStartupPublications(
  context: BrowserContext,
  events: Array<BrowserEvidence>,
  database: string,
): Promise<void> {
  const writer = await open(context, database, 'writer')
  const before = [{ id: 'before', name: 'before' }]
  await writer.evaluate((rows) => window.crossTab!.import(rows), before)
  const receiver = await open(
    context,
    database,
    'receiver',
    false,
    '&hold=startup',
  )
  assertNativeObservation(
    (await observe(receiver)).status,
    'loading',
    'native startup status',
  )
  await receiver.evaluate(() => window.crossTab!.subscribe(false))
  const changed = { id: 'peer', name: 'peer' }
  const pending = writer.evaluate((row) => window.crossTab!.write(row), changed)
  void pending.catch(() => undefined)
  await writer.waitForFunction(() =>
    window.crossTab!.observe().writes.some((status) => status === 'pending'),
  )
  await receiver.evaluate(() => window.crossTab!.releaseBarrier())
  await pending
  await receiver.evaluate(() => window.crossTab!.ready())
  await receiver.waitForFunction(
    () => window.crossTab!.observe().callbacks.completed === 1,
  )
  await receiver.evaluate(() => window.crossTab!.subscribe(true))
  const state = await observe(receiver)
  const traces = await receiver.evaluate(() => window.crossTab!.subscriptions())
  const effects = [
    { rows: before, deletes: [], replace: false },
    { rows: [changed], deletes: [], replace: false },
  ]
  assertPublicationHistory([], state.publications, effects, 'native startup')
  assertPublicationHistory(
    [],
    traces[0]!,
    effects,
    'subscription during startup',
  )
  assertPublicationHistory(
    [],
    traces[1]!,
    [{ rows: [...before, changed], deletes: [], replace: false }],
    'subscription after startup',
  )
  assertSnapshot(
    (await observe(await open(context, database, 'fresh'))).rows,
    [...before, changed],
    'startup independent restore',
  )
}

export async function nativeReloadReadiness(
  context: BrowserContext,
  events: Array<BrowserEvidence>,
  database: string,
): Promise<void> {
  const page = await open(context, database, 'reloaded')
  const rows = [{ id: 1, name: 'durable restore' }]
  await page.evaluate((items) => window.crossTab!.import(items), rows)
  const receipt = await page.evaluate(() => window.crossTab!.flushEvidence())
  await page.goto(
    `/e2e/indexed-db/browser.html?database=${database}&tab=reloaded&hold=startup`,
  )
  await page.waitForFunction(() => window.crossTab !== undefined)
  retainedDocument(events, receipt)
  const pending = await observe(page)
  assertNativeObservation(
    pending.status,
    'loading',
    'native reload acquiring status',
  )
  expect(pending.reads).toContain('pending')
  expect(() =>
    assertSnapshot(
      pending.rows,
      rows,
      'reload before native restore completes',
    ),
  ).toThrow('public rows')
  await page.evaluate(() => window.crossTab!.releaseBarrier())
  await page.evaluate(() => window.crossTab!.ready())
  assertSnapshot(
    (await observe(page)).rows,
    rows,
    'reload after native restore completes',
  )
}

export async function nativeOrderedLocalUpdate(
  context: BrowserContext,
  database: string,
): Promise<void> {
  const writer = await open(context, database, 'local-order')
  await writer.evaluate(() => window.crossTab!.holdInsert())
  const expected = [{ id: 'held', name: 'newer edit' }]
  const later = writer.evaluate(
    (row) => window.crossTab!.write(row),
    expected[0]!,
  )
  await writer.waitForFunction(() =>
    window.crossTab!.observe().rows.some((row) => row.name === 'newer edit'),
  )
  const before = await writer.evaluate(() => window.crossTab!.durable())
  await writer.evaluate(() => window.crossTab!.settleInsert(true))
  await later
  assertSnapshot(before, [], 'native earlier handler held: durable')
  assertSnapshot(
    await writer.evaluate(() => window.crossTab!.durable()),
    expected,
    'native local order: durable',
  )
  assertSnapshot(
    (await observe(writer)).rows,
    expected,
    'native local order: public',
  )
  const fresh = await open(context, database, 'local-order-restore')
  assertSnapshot(
    (await observe(fresh)).rows,
    expected,
    'native local order: restore',
  )
}

export async function nativeUnversionedUpdate(
  context: BrowserContext,
  database: string,
): Promise<void> {
  const writer = await open(context, database, 'raw-writer')
  const initial = { id: 1, name: 'before', optional: 1 }
  await writer.evaluate((row) => window.crossTab!.rawWrite(row), initial)
  const receiver = await open(context, database, 'unversioned-receiver')
  assertSnapshot(
    (await observe(receiver)).rows,
    [initial],
    'native unversioned restore',
  )
  const before = await observe(receiver)
  const current = { id: 1, name: 'after' }
  await writer.evaluate((row) => window.crossTab!.rawWrite(row), current)
  await receiver.waitForFunction(
    (count) => window.crossTab!.observe().callbacks.completed >= count + 2,
    before.callbacks.completed,
  )
  const after = await observe(receiver)
  assertNativeObservation(after.status, 'ready', 'native unversioned status')
  assertSnapshot(after.rows, [current], 'native unversioned duplicate delivery')
  assertSnapshot(
    await receiver.evaluate(() => window.crossTab!.durable()),
    [current],
    'native unversioned durable',
  )
  const fresh = await open(context, database, 'unversioned-restore')
  assertSnapshot(
    (await observe(fresh)).rows,
    [current],
    'native unversioned fresh restore',
  )
}

export async function nativeReceiverAbort(
  context: BrowserContext,
  database: string,
  obsolete: boolean,
): Promise<void> {
  const writer = await open(context, database, 'writer')
  const receiver = await open(context, database, 'receiver')
  if (obsolete) await writer.evaluate(() => window.crossTab!.armWriteBarrier())
  else await receiver.evaluate(() => window.crossTab!.abortNextRead())
  await writer.evaluate(() =>
    window.crossTab!.write({ id: 1, name: 'durable' }),
  )
  await receiver.waitForFunction(
    () => window.crossTab!.observe().callbacks.started === 1,
  )
  if (obsolete) {
    expect((await observe(receiver)).callbacks.completed).toBe(0)
    await receiver.evaluate(() => window.crossTab!.restart(true))
    await writer.evaluate(() => window.crossTab!.releaseBarrier())
    await receiver.evaluate(() => window.crossTab!.ready())
  }
  await receiver.waitForFunction(
    () => window.crossTab!.observe().callbacks.completed === 1,
  )
  const state = await observe(receiver)
  expect(state.reads).toContain('abort')
  // After Collection readiness, an active receiver that misses a peer
  // change stops syncing: the Collection's `error`, with its rows and
  // status kept.
  assertNativeObservation(state.status, 'ready', 'native abort status')
  if (obsolete)
    assertNativeObservation(
      state.syncError,
      null,
      'native obsolete abort problem',
    )
  else
    assertNativeObservation(
      typeof state.syncError,
      'string',
      'native active abort problem',
    )
  if (obsolete)
    assertStatuses(
      state.statuses,
      ['idle', 'loading', 'ready', 'cleaned-up'],
      'obsolete native abort',
    )
  else expect(state.requestProgress).toBe(1)
  assertSnapshot(
    state.rows,
    obsolete ? [{ id: 1, name: 'durable' }] : [],
    'native abort rows',
  )
}
