/**
 * These native witnesses exercise the public state application boundary of
 * admitted IndexedDB writes. Authored rows determine whole publications and
 * the surviving snapshot. The original Playwright registration and native
 * Vitest lane share their actual same-origin operations and comparisons.
 */
import { expect } from '@playwright/test'
import {
  OracleMismatch,
  assertNativeObservation,
  assertPublicationHistory,
  assertSnapshot,
  assertStatuses,
} from '../../tests/indexed-db/cross-tab-oracle'
import { retainedDocument } from './browser-evidence-oracle'
import { observe, open } from './cross-tab-support'
import type { BrowserContext } from '@playwright/test'
import type { BrowserEvidence } from './browser'

export async function nativeOverlap(
  context: BrowserContext,
  events: Array<BrowserEvidence>,
  database: string,
  split: boolean,
  requireProductionLaw = false,
) {
  const writer = await open(context, database, 'writer')
  const before = [
    { id: 1, name: 'old a', optional: 7 },
    { id: 2, name: 'old b', optional: 8 },
  ]
  const after = [
    { id: 1, name: 'new a' },
    { id: 2, name: 'new b' },
  ]
  await writer.evaluate((rows) => window.crossTab!.import(rows), before)
  const receiver = await open(context, database, 'receiver', split)
  await receiver.evaluate(() => window.crossTab!.holdInsert())
  const held = { id: 'held', name: 'unaccepted local intent' }
  const initial = await observe(receiver)
  assertSnapshot(
    initial.rows,
    [...before, held],
    'held handler before native overlap',
  )
  await writer.evaluate(() => window.crossTab!.armWriteBarrier())
  await writer.evaluate((rows) => window.crossTab!.repeatImport(rows), after)
  await receiver.waitForFunction(
    () =>
      window.crossTab!.observe().reads.filter((status) => status === 'pending')
        .length >= 2,
  )
  const pending = await observe(receiver)
  expect(
    pending.callbacks.started - pending.callbacks.completed,
    'two native callbacks overlap',
  ).toBe(2)
  expect(pending.handlerStatus).toBe('pending')
  await writer.evaluate(() => window.crossTab!.releaseBarrier())
  await receiver.waitForFunction(() => {
    const state = window.crossTab!.observe()
    return (
      state.callbacks.completed === 2 &&
      state.reads.every((status) => status !== 'pending')
    )
  })
  const finished = await observe(receiver)
  assertSnapshot(
    finished.rows,
    [...after, held],
    'native final rows including optimistic intent',
  )
  assertStatuses(
    finished.statuses,
    ['idle', 'loading', 'ready'],
    'native receiver status',
  )
  assertNativeObservation(finished.failures, [], 'native replacement failures')
  const receipt = await receiver.evaluate(() =>
    window.crossTab!.flushEvidence(),
  )
  expect(
    receipt.handlerStatus,
    'evidence transfer did not settle the handler',
  ).toBe('pending')
  const retained = retainedDocument(events, receipt)
  const publications = retained
    .filter(
      (event) =>
        event.sequence >= initial.sequence && event.type === 'publication',
    )
    .map((event) => {
      if (event.type !== 'publication') throw new Error('not a publication')
      return event.publication
    })
  // Destruction is real. All checking below uses runner-owned values.
  await receiver.close()
  expect(retainedDocument(events, receipt)).toEqual(retained)
  expect(() =>
    retainedDocument(
      events.filter(
        (event) => event.document !== receipt.document || event.sequence !== 0,
      ),
      receipt,
    ),
  ).toThrow('evidence capture at page destruction')
  let failure: unknown
  try {
    assertPublicationHistory(
      [...before, held],
      publications,
      [{ rows: [...after, held], deletes: [], replace: true }],
      'native replacement',
    )
  } catch (error) {
    failure = error
  }
  if (split && !requireProductionLaw) {
    expect(finished.injected, 'schedule-dependent mutant reached').toBe(1)
    expect(failure).toBeInstanceOf(OracleMismatch)
    expect(failure).toMatchObject({
      law: 'atomic publication',
      checkpoint: 'native replacement publication 0',
    })
  } else if (failure !== undefined) throw failure
  const restored = await open(context, database, 'restored')
  assertSnapshot(
    (await observe(restored)).rows,
    after,
    'fresh restore excludes unaccepted closed-page intent',
  )
  await restored.evaluate(() =>
    window.crossTab!.write({ id: 'suffix', name: 'ordinary write' }),
  )
  assertSnapshot(
    (await observe(restored)).rows,
    [...after, { id: 'suffix', name: 'ordinary write' }],
    'successful suffix after page close',
  )
  await writer.evaluate(() => window.crossTab!.cleanup())
  await writer.close()
  await restored.evaluate(() => window.crossTab!.cleanup())
  await restored.close()
  return {
    inputReconstructed: true,
    premiseReached:
      pending.callbacks.started - pending.callbacks.completed === 2,
    sameFailure:
      failure instanceof OracleMismatch &&
      failure.law === 'atomic publication' &&
      failure.checkpoint === 'native replacement publication 0',
  }
}

export async function nativeHeldInsert(
  context: BrowserContext,
  database: string,
  accept: boolean,
): Promise<void> {
  const writer = await open(context, database, 'writer')
  const receiver = await open(context, database, 'receiver')
  await receiver.evaluate(() => window.crossTab!.holdInsert())
  const peer = { id: 'held', name: 'accepted peer' }
  const local = { id: 'held', name: 'unaccepted local intent' }
  await writer.evaluate((row) => window.crossTab!.write(row), peer)
  await receiver.waitForFunction(
    () => window.crossTab!.observe().callbacks.completed === 1,
  )
  const pending = await observe(receiver)
  expect(pending.handlerStatus).toBe('pending')
  assertSnapshot(pending.rows, [local], 'native pending whole-row intent')
  await receiver.evaluate(
    (success) => window.crossTab!.settleInsert(success),
    accept,
  )
  await receiver.waitForFunction(
    () => window.crossTab!.observe().handlerStatus !== 'pending',
  )
  assertNativeObservation(
    (await observe(receiver)).handlerStatus,
    accept ? 'fulfilled' : 'rejected',
    'native settled handler',
  )
  const expected = accept ? local : peer
  assertSnapshot(
    (await observe(receiver)).rows,
    [expected],
    'native settled intent',
  )
  if (accept)
    await writer.waitForFunction(
      () => window.crossTab!.observe().callbacks.completed === 1,
    )
  assertSnapshot(
    (await observe(writer)).rows,
    [expected],
    'native settled peer',
  )
  assertSnapshot(
    (await observe(await open(context, database, 'fresh'))).rows,
    [expected],
    'native settled restore',
  )
}

export const nativeRetirementReasons = [
  'explicit',
  'upgrade',
  'delete',
] as const
export const nativeRetirementKinds = [
  'insert',
  'update',
  'delete',
  'clear',
  'import',
] as const
export type NativeRetirementHistory = {
  reason: (typeof nativeRetirementReasons)[number]
  kind: (typeof nativeRetirementKinds)[number]
  abort: boolean
}

export async function nativeAdmittedWrite(
  context: BrowserContext,
  database: string,
  { reason, kind, abort }: NativeRetirementHistory,
): Promise<void> {
  const a = await open(context, database, 'owner')
  const before = [{ id: 1, name: 'before' }]
  await a.evaluate((rows) => window.crossTab!.import(rows), before)
  const b = await open(context, database, 'administrator')
  await a.evaluate(() => window.crossTab!.openBlocker())
  await a.evaluate(() => window.crossTab!.holdStorage())
  const writesBefore = (await observe(a)).writes.length
  if (abort) await a.evaluate(() => window.crossTab!.abortNextWrite())
  await a.evaluate(
    (value) => window.crossTab!.startRetirementWrite(value),
    kind,
  )
  await a.waitForFunction(
    (count) => window.crossTab!.observe().writes.length === count + 1,
    writesBefore,
  )
  expect((await observe(a)).retirement.outcome).toBe('pending')
  if (reason === 'explicit')
    await a.evaluate(() => window.crossTab!.closeDescriptor())
  else {
    await b.evaluate((value) => window.crossTab!.startSchema(value), reason)
    await a.waitForFunction(
      () => window.crossTab!.observe().versionChanges === 1,
    )
  }
  const statusAtRetirement = (await observe(a)).status
  await a.evaluate(() => window.crossTab!.releaseBarrier())
  await a.evaluate(() => window.crossTab!.retirementDone())
  const after = await observe(a)
  assertNativeObservation(
    statusAtRetirement,
    'crashed',
    'native source retirement',
  )
  const expected = abort
    ? before
    : kind === 'insert'
      ? [...before, { id: 2, name: 'inserted' }]
      : kind === 'update'
        ? [{ id: 1, name: 'updated' }]
        : kind === 'import'
          ? [{ id: 2, name: 'replacement' }]
          : []
  assertNativeObservation(
    after.retirement.outcome,
    abort ? 'rejected' : 'fulfilled',
    'native admitted write receipt',
  )
  if (abort) {
    expect(after.retirement.native.at(-1)).not.toBe('complete')
    await a.waitForFunction(
      () => window.crossTab!.observe().writes.at(-1) === 'abort',
    )
  } else expect(after.retirement.native.at(-1)).toBe('complete')
  assertSnapshot(
    after.retirement.rows,
    expected,
    'native source at caller settlement',
  )
  assertSnapshot(after.rows, expected, 'native retired public rows')
  assertSnapshot(
    await a.evaluate(() => window.crossTab!.blockerRows()),
    expected,
    'native retired disk rows',
  )
  assertNativeObservation(after.status, 'crashed', 'native retained crash')
  const retiredAt = after.statuses.indexOf('crashed')
  expect(retiredAt).toBeGreaterThanOrEqual(0)
  expect(
    after.statuses.slice(retiredAt).every((status) => status === 'crashed'),
  ).toBe(true)
  await a.evaluate(() => window.crossTab!.closeBlocker())
  if (reason !== 'explicit')
    await b.waitForFunction(
      () => window.crossTab!.observe().schema.status === 'complete',
    )
}
