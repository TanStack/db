/**
 * Real same-origin pages receive the controlled transaction-scope premise.
 * An import's native completion admits a test-owned blocking transaction before
 * the adapter broadcasts. Two native message callbacks then start readonly
 * transactions while that blocker remains live. No callback is manually
 * dispatched and no transaction awaits an unrelated promise.
 *
 * The authored two-row replacement is the reference. A local held insert is
 * independently overlaid under the core optimistic contract. The split mutant
 * requires the observed overlap, publishes a partial replacement, then repairs
 * it. Runner-owned raw evidence must retain the same atomic-publication failure
 * after closing the receiver while its local handler is still pending.
 */
import { expect, test } from '@playwright/test'
import {
  assertReplay,
  assertSnapshot,
} from '../../tests/indexed-db/cross-tab-oracle'
import { runCampaign } from '../../tests/indexed-db/campaign'
import {
  oracleFixedSeed,
  oraclePropertyOptions,
  oracleReplayTest,
  oracleRoute,
  oracleRuns,
} from '../../tests/oracle-config'
import {
  nativeOrderedLocalUpdate,
  nativeReceiverAbort,
  nativeReloadReadiness,
  nativeStartupPublications,
  nativeUnversionedUpdate,
  nativeWholeRowOmission,
} from './cross-tab-native-publication-oracle'
import {
  nativeAdmittedWrite,
  nativeHeldInsert,
  nativeOverlap,
  nativeRetirementKinds,
  nativeRetirementReasons,
} from './cross-tab-native-settlement-oracle'
import {
  nativeHistory,
  nativeHistoryRun,
} from './cross-tab-native-history-oracle'
import { closePages, observe, open, withPages } from './cross-tab-support'
import type { BrowserContext } from '@playwright/test'

// Each routed test below receives one enumerated history of an owner in
// tests/indexed-db/cross-tab-native-oracle.browser.test.ts. It runs that
// owner's shared driver, whose authored rows and cross-tab-oracle.ts
// comparisons judge the result, on this runner's own Playwright pages.
test('native overlapping reads publish whole snapshots and retain evidence across page close', async ({
  context,
}) => {
  oracleRoute(`case`)
  await withPages(context, (events, database) =>
    nativeOverlap(context, events, database, false).then(() => {}),
  )
})
// The split mutant is the settlement owner's calibration, received here with
// a second replay that must reproduce the same law and checkpoint.
test('replays the same schedule-dependent publication violation after evidence survives page close', async ({
  context,
}) => {
  oracleRoute(`calibration`)
  await withPages(context, async (events, database) => {
    const first = await nativeOverlap(context, events, database, true)
    const replay = await nativeOverlap(
      context,
      events,
      `${database}-replay`,
      true,
    )
    assertReplay(first)
    assertReplay(replay)
    await test.info().attach('replay', {
      body: JSON.stringify({
        first,
        replay,
        law: 'atomic publication',
        checkpoint: 'native replacement publication 0',
      }),
      contentType: 'application/json',
    })
  })
})

// The fixed campaign stands aside during every path replay. A path replay of
// `indexeddb.browser-native-history` runs only the fresh campaign, from its
// recorded seed and path.
const nativeHistoryProperty = `indexeddb.browser-native-history`
async function nativeHistoryCampaign(
  context: BrowserContext,
  options: { numRuns: number; seed?: number; path?: string },
) {
  await withPages(context, async (events, database) => {
    let count = 0
    await runCampaign(
      `native-${test.info().project.name}`,
      nativeHistory,
      async (steps, receipt) => {
        let primary: unknown
        try {
          await nativeHistoryRun(
            context,
            events,
            `${database}-${count++}`,
            steps,
            receipt.reach,
          )
        } catch (error) {
          primary = error
        }
        const cleanup = await closePages(context)
        if (cleanup.length)
          throw new AggregateError(cleanup, 'Native history cleanup failed', {
            cause: primary,
          })
        if (primary !== undefined) throw primary
      },
      {
        runs: options.numRuns,
        seed: options.seed,
        path: options.path,
        environment: `${test.info().project.name} ${context.browser()!.version()}`,
      },
    )
  })
}

oracleReplayTest(test)(
  `native authored histories preserve every publication (fixed)`,
  ({ context }) =>
    nativeHistoryCampaign(
      context,
      oracleFixedSeed(1179, { numRuns: oracleRuns(10) }),
    ),
)
oracleReplayTest(test, nativeHistoryProperty)(
  `native authored histories preserve every publication (fresh)`,
  ({ context }) =>
    nativeHistoryCampaign(
      context,
      oraclePropertyOptions(10, nativeHistoryProperty),
    ),
)

// Explicit manual acceptance creates ordered storage transactions before either
// notification can run. Automatic write ordering has a separate native witness.
// The write-complete gate is queued after both writes, before their reads.
// B therefore receives a normal full-row update, without any truncate.
test('native ordered delete and reinsert removes omitted fields through an ordinary update', async ({
  context,
}) => {
  oracleRoute(`case`)
  await withPages(context, (events, database) =>
    nativeWholeRowOmission(context, events, database),
  )
})

for (const operation of ['upgrade', 'delete'] as const)
  test(`managed versionchange retains in-flight native work during ${operation}`, async ({
    context,
  }) => {
    await withPages(context, async (_events, database) => {
      const a = await open(context, database, 'a')
      const row = { id: 1, name: 'retained' }
      await a.evaluate((value) => window.crossTab!.write(value), row)
      const b = await open(context, database, 'b')
      await a.evaluate(() => window.crossTab!.holdStorage())
      await b.evaluate(
        (action) => window.crossTab!.startSchema(action),
        operation,
      )
      await a.waitForFunction(
        () => window.crossTab!.observe().versionChanges === 1,
      )
      expect((await observe(b)).schema.status).toBe('pending')
      await a.evaluate(() => window.crossTab!.releaseBarrier())
      await b.waitForFunction(
        () => window.crossTab!.observe().schema.status === 'complete',
      )
      expect((await observe(b)).versionChanges).toBe(1)
      const outcome = await a.evaluate(async () => {
        try {
          await window.crossTab!.write({ id: 'closed', name: 'closed' })
          return 'fulfilled'
        } catch {
          return 'rejected'
        }
      })
      expect(outcome).toBe('rejected')
      assertSnapshot(
        (await observe(a)).rows,
        [row],
        'closed descriptor rollback',
      )
      const fresh = await open(
        context,
        database,
        'fresh',
        false,
        operation === 'upgrade' ? '&version=2' : '',
      )
      assertSnapshot(
        (await observe(fresh)).rows,
        operation === 'upgrade' ? [row] : [],
        'native schema restore',
      )
      await fresh.evaluate(() =>
        window.crossTab!.write({ id: 'suffix', name: 'suffix' }),
      )
    })
  })

for (const obsolete of [false, true])
  test(`native receiver abort reports ${obsolete ? 'obsolete' : 'active'} Collection status`, async ({
    context,
  }) => {
    oracleRoute(`case`)
    await withPages(context, (_events, database) =>
      nativeReceiverAbort(context, database, obsolete),
    )
  })

test('subscriptions acquired before and during native startup observe peer progress', async ({
  context,
}) => {
  oracleRoute(`case`)
  await withPages(context, (events, database) =>
    nativeStartupPublications(context, events, database),
  )
})

test('an unmanaged native blocker preserves pending deletion until it closes', async ({
  context,
}) => {
  await withPages(context, async (_events, database) => {
    const owner = await open(context, database, 'owner')
    const row = { id: 1, name: 'retained while blocked' }
    await owner.evaluate((value) => window.crossTab!.write(value), row)
    await owner.evaluate(() => window.crossTab!.openBlocker())
    await owner.evaluate(() => window.crossTab!.startSchema('delete'))
    await owner.waitForFunction(
      () => window.crossTab!.observe().schema.blocked === 1,
    )
    const blocked = await observe(owner)
    expect(blocked.schema.status).toBe('pending')
    assertSnapshot(blocked.rows, [row], 'native blocked deletion')
    await owner.evaluate(() => window.crossTab!.closeBlocker())
    await owner.waitForFunction(
      () => window.crossTab!.observe().schema.status === 'complete',
    )
    assertSnapshot(
      (await observe(await open(context, database, 'restored'))).rows,
      [],
      'native deletion restore',
    )
  })
})

test('native write abort after request progress rejects without durable rows or versions', async ({
  context,
}) => {
  await withPages(context, async (_events, database) => {
    const writer = await open(context, database, 'writer')
    const peer = await open(context, database, 'peer')
    const original = { id: 1, name: 'retained' }
    await writer.evaluate((row) => window.crossTab!.write(row), original)
    await peer.waitForFunction(
      () => window.crossTab!.observe().callbacks.completed === 1,
    )
    const versions = await writer.evaluate(() => window.crossTab!.versions())
    const before = await observe(writer)
    await writer.evaluate(() => window.crossTab!.abortNextWrite())
    const result = await writer.evaluate(async () => {
      try {
        await window.crossTab!.write({ id: 2, name: 'aborted' })
        return 'fulfilled'
      } catch {
        return 'rejected'
      }
    })
    expect(result).toBe('rejected')
    const after = await observe(writer)
    expect(after.requestProgress).toBe(1)
    expect(after.callbacks.posts).toBe(before.callbacks.posts)
    assertSnapshot(after.rows, [original], 'native aborted public')
    assertSnapshot(
      await writer.evaluate(() => window.crossTab!.durable()),
      [original],
      'native aborted durable',
    )
    expect(await writer.evaluate(() => window.crossTab!.versions())).toEqual(
      versions,
    )
    assertSnapshot(
      (await observe(peer)).rows,
      [original],
      'native aborted peer',
    )
    await writer.evaluate(() =>
      window.crossTab!.write({ id: 3, name: 'suffix' }),
    )
    assertSnapshot(
      (await observe(await open(context, database, 'fresh'))).rows,
      [original, { id: 3, name: 'suffix' }],
      'native aborted successful suffix',
    )
  })
})

for (const accept of [false, true])
  test(`a held native insert ${accept ? 'confirms' : 'rolls back'} after ordered peer persistence`, async ({
    context,
  }) => {
    oracleRoute(`case`)
    await withPages(context, (_events, database) =>
      nativeHeldInsert(context, database, accept),
    )
  })

test('native reload readiness waits for its establishing storage read', async ({
  context,
}) => {
  oracleRoute(`case`)
  await withPages(context, (events, database) =>
    nativeReloadReadiness(context, events, database),
  )
})

// Native administrative deletion witness. Hold only the old success callback;
// its late delivery grants no authority over a recreated Collection.
test('late administrative deletion receipt preserves a recreated database snapshot', async ({
  context,
}) => {
  await withPages(context, async (_events, database) => {
    const old = await open(context, database, 'deleted')
    await old.evaluate(() => window.crossTab!.holdDeletionReceipt())
    const fresh = await open(context, database, 'recreated')
    const expected = [{ id: 1, name: 'new incarnation' }]
    await fresh.evaluate((rows) => window.crossTab!.import(rows), expected)
    const before = await observe(fresh)
    await old.evaluate(() => window.crossTab!.releaseDeletionReceipt())
    const after = await observe(fresh)
    expect(after.callbacks.completed).toBe(before.callbacks.completed)
    expect(after.status).toBe('ready')
    assertSnapshot(after.rows, expected, 'native stale deletion: public')
    assertSnapshot(
      await fresh.evaluate(() => window.crossTab!.durable()),
      expected,
      'native stale deletion: durable',
    )
    const restored = await open(context, database, 'restored')
    assertSnapshot(
      (await observe(restored)).rows,
      expected,
      'native stale deletion: fresh restore',
    )
  })
})

// The native host receives the same held-earlier/accepted-later premise as the
// local-write-order owner. Public optimistic rows are separate from durability.
test('persists a later local update after a held insert in mutation order', async ({
  context,
}) => {
  oracleRoute(`case`)
  await withPages(context, (_events, database) =>
    nativeOrderedLocalUpdate(context, database),
  )
})

// The browser supplies absent metadata, native reads and duplicate native
// messages. The model is the authored full row; no timestamp or version lookup
// computes truth. This receives the controlled transport owner's missing-version
// premise without claiming wrapper writes automatically notify other tabs.
test('native invalidation reconciles rows without version metadata', async ({
  context,
}) => {
  oracleRoute(`case`)
  await withPages(context, (_events, database) =>
    nativeUnversionedUpdate(context, database),
  )
})

// A second native deletion supplies a new versionchange on recreated peers,
// while an unmanaged connection keeps its completion pending. The old native
// success callback and its actual BroadcastChannel message remain independently
// releasable. A prior lifetime cannot supply the newer operation's completion.
test('an old native deletion receipt cannot complete a newer blocked deletion', async ({
  context,
}) => {
  await withPages(context, async (_events, database) => {
    const old = await open(context, database, 'first-delete')
    await old.evaluate(() => window.crossTab!.holdDeletionReceipt())
    const owner = await open(context, database, 'second-delete')
    const expected = [{ id: 1, name: 'recreated' }]
    await owner.evaluate((rows) => window.crossTab!.import(rows), expected)
    const peer = await open(context, database, 'recreated-peer')
    await owner.evaluate(() => window.crossTab!.openBlocker())
    await owner.evaluate(() => window.crossTab!.startSchema('delete'))
    // Versionchange proves the newer native request reached this connection.
    // The live unmanaged handle and the pending caller below prove deletion
    // cannot have completed; engine-specific blocked-event timing is irrelevant.
    await peer.waitForFunction(
      () => window.crossTab!.observe().versionChanges === 1,
    )
    const before = await observe(peer)
    await old.evaluate(() => window.crossTab!.releaseDeletionReceipt())
    const after = await observe(peer)
    expect(after.status).toBe('crashed')
    expect(after.callbacks.completed).toBe(before.callbacks.completed)
    const durable = await owner.evaluate(() => window.crossTab!.blockerRows())
    const state = await observe(owner)
    await owner.evaluate(() => window.crossTab!.closeBlocker())
    await owner.waitForFunction(
      () => window.crossTab!.observe().schema.status === 'complete',
    )
    expect(state.schema.status).toBe('pending')
    assertSnapshot(
      durable,
      expected,
      'native newer deletion still blocked: durable',
    )
    assertSnapshot(
      after.rows,
      expected,
      'native old receipt cannot complete newer deletion',
    )
  })
})

// Native receiving lane for the formal finish policy. A real transaction holds
// each admitted adapter write while another page requests upgrade/deletion (or
// the owner explicitly closes). Success/abort, caller-time source rows, retained
// crashed status, and raw storage are separate observations. The unmanaged read
// connection keeps administrative deletion pending until those checks finish.
for (const reason of nativeRetirementReasons)
  for (const kind of nativeRetirementKinds)
    for (const abort of [false, true])
      test(`native admitted ${kind} ${abort ? 'aborts' : 'commits'} after ${reason} closure`, async ({
        context,
      }) => {
        oracleRoute(`case`)
        await withPages(context, (_events, database) =>
          nativeAdmittedWrite(context, database, { reason, kind, abort }),
        )
      })

// Chromium DevTools supplies actual abnormal closure, including native aborts;
// no synthetic close event or test-triggered transaction.abort supplies it.
// Site-data clearing also deletes storage, so retained public rows and empty
// fresh restore are distinct observations. Other engines have no equivalent
// control in this runner; their normal closure laws remain in the matrix above.
for (const phase of [
  'loading',
  'insert',
  'update',
  'delete',
  'clear',
  'import',
] as const) {
  test(`forced native closure aborts admitted ${phase} and retains its snapshot`, async ({
    context,
    browserName,
  }) => {
    test.skip(
      browserName !== 'chromium',
      'Native force-close control uses Chromium DevTools',
    )
    await withPages(context, async (_events, database) => {
      const loading = phase === 'loading'
      const page = await open(
        context,
        database,
        'owner',
        false,
        loading ? '&hold=startup' : '',
      )
      const before = loading ? [] : [{ id: 1, name: 'before' }]
      if (!loading) {
        await page.evaluate((rows) => window.crossTab!.import(rows), before)
        await page.evaluate(() => window.crossTab!.holdStorage())
        const count = (await observe(page)).writes.length
        await page.evaluate(
          (kind) => window.crossTab!.startRetirementWrite(kind),
          phase,
        )
        await page.waitForFunction(
          (length) => window.crossTab!.observe().writes.length === length + 1,
          count,
        )
        expect((await observe(page)).retirement.outcome).toBe('pending')
      } else expect((await observe(page)).reads).toContain('pending')
      const cdp = await context.newCDPSession(page)
      try {
        await cdp.send('Storage.clearDataForOrigin', {
          origin: new URL(page.url()).origin,
          storageTypes: 'indexeddb',
        })
        await page.waitForFunction(
          () => window.crossTab!.observe().nativeCloses === 1,
        )
        await expect(
          page.evaluate(() => window.crossTab!.releaseBarrier()),
        ).rejects.toThrow()
        if (!loading)
          await page.evaluate(() => window.crossTab!.retirementDone())
        const after = await observe(page)
        expect(after.status).toBe('crashed')
        assertSnapshot(after.rows, before, 'forced-close retained snapshot')
        if (loading) expect(after.reads.at(-1)).toBe('abort')
        else {
          expect(after.retirement.outcome).toBe('rejected')
          expect(after.writes.at(-1)).toBe('abort')
        }
        const restored = await open(context, database, 'fresh')
        assertSnapshot(
          (await observe(restored)).rows,
          [],
          'site-data deletion empties fresh storage',
        )
      } finally {
        await cdp.detach()
      }
    })
  })
}
