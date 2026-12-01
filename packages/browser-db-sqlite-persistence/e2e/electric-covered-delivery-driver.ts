/** Hold real Electric responses and Browser commit notices independently. */
import { expect } from 'vitest'
import { makePgClient } from '../../db-collection-e2e/support/global-setup'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import type { Page } from '@playwright/test'
import type {} from './electric-source-prefix.opfs'

export type CoveredDelivery = {
  operation: `insert` | `update`
  successor: `valid` | `invalid`
  label: string
  retained: string
}

const observe = (page: Page) =>
  page.evaluate(() => window.__electricSourcePrefix!.observe())
const call = (
  page: Page,
  method:
    | `releaseOne`
    | `releaseFetch`
    | `arm`
    | `recordPublications`
    | `holdCommitNotices`
    | `releaseCommitNotices`,
) => page.evaluate((name) => window.__electricSourcePrefix![name](), method)
const match = (page: Page, label: string) =>
  page.evaluate(
    (value) =>
      window
        .__electricSourcePrefix!.releaseMatchingWrite(value)
        .then(() => undefined, String),
    label,
  )
const ready = (page: Page) =>
  expect
    .poll(async () => (await observe(page)).status, { timeout: 20_000 })
    .toBe(`ready`)
const awaitLabel = (page: Page, id: string, label: string) =>
  expect
    .poll(
      async () =>
        (await observe(page)).baseRows.find((row) => row.id === id)?.label,
      { timeout: 20_000 },
    )
    .toBe(label)
type Position = { handle?: string; offset?: string; kind?: string }
const position = (state: Awaited<ReturnType<typeof observe>>) =>
  state.resume as Position | undefined
const at = (current: Position | undefined, expected: Position | undefined) =>
  Boolean(
    current?.handle &&
    current.offset &&
    expected?.handle === current.handle &&
    expected.offset === current.offset,
  )

// Offsets and handles are provider-owned. Report equality at authored cuts so
// fresh PostgreSQL tables and SDK retries do not alter the trace.
const snapshot = (
  state: Awaited<ReturnType<typeof observe>>,
  expected?: Position,
) => ({
  status: state.status,
  rows: state.baseRows,
  durableRows: state.durableRows,
  subscriberRows: state.subscriberRows,
  publications: state.publications,
  sourceErrors: state.sourceErrors,
  error: state.error,
  compatible: state.compatible,
  continuedAtExpected: at(position(state), expected),
  reset: position(state)?.kind === `reset`,
})

async function holdCompleteWrite(page: Page) {
  for (let i = 0; i < 12; i++) {
    await expect
      .poll(async () => (await observe(page)).pending.length, {
        timeout: 15_000,
      })
      .toBeGreaterThan(0)
    const pending = await observe(page)
    const writes = pending.pendingChanges[0]!
    // This witness releases and acknowledges one complete response. The
    // interleaved receiving histories cover writes split across responses.
    if (writes.length && !pending.pendingComplete[0])
      throw new Error(`The exact held delivery was split across HTTP responses`)
    if (writes.length) {
      return {
        writes,
        request: pending.pendingRequests[0],
        end: {
          handle: pending.pendingHandles[0] ?? undefined,
          offset: pending.pendingOffsets[0] ?? undefined,
        },
      }
    }
    await call(page, `releaseOne`)
  }
  throw new Error(
    `Electric delivered no completed response with the held write`,
  )
}

export async function recordCoveredDelivery(root: Page, plan: CoveredDelivery) {
  const id = globalThis.crypto.randomUUID().replaceAll(`-`, ``).slice(0, 12)
  const table = `ec_${id}`
  const pg = makePgClient()
  const cleanup: Array<() => unknown> = []
  return retainOracleCleanupObservation(async () => {
    await pg.connect()
    cleanup.push(() => pg.end())
    await pg.query(
      `CREATE TABLE public.${table} (id TEXT PRIMARY KEY, label TEXT NOT NULL, extra TEXT NOT NULL)`,
    )
    cleanup.unshift(() => pg.query(`DROP TABLE public.${table}`))
    await pg.query(
      `INSERT INTO public.${table} VALUES ('anchor', 'anchor', 'anchor')`,
    )
    if (plan.operation === `update`)
      await pg.query(
        `INSERT INTO public.${table} VALUES ('target', 'initial', 'initial')`,
      )
    const errors: Array<string> = []
    const open = async ({ holdInitial = false, holdFetch = false } = {}) => {
      const page = await root.context().newPage()
      page.on(`pageerror`, (error) => errors.push(error.message))
      const close = async () => {
        if (page.isClosed()) return
        try {
          errors.push(
            ...(await page.evaluate(
              () => window.__electricSourcePrefix?.cleanup() ?? [],
            )),
          )
        } finally {
          await page.close()
        }
      }
      cleanup.unshift(close)
      const url = new URL(root.url())
      url.search = new URLSearchParams({
        databaseId: `ec-${id}`,
        collectionId: `items`,
        table,
        includeExtra: `true`,
        holdInitial: String(holdInitial),
        holdFetch: String(holdFetch),
      }).toString()
      await page.goto(url.toString())
      await page.waitForFunction(
        () =>
          window.__electricSourcePrefix || window.__electricSourcePrefixFailure,
        undefined,
        { timeout: 45_000 },
      )
      const failure = await page.evaluate(
        () => window.__electricSourcePrefixFailure,
      )
      if (failure) throw new Error(failure)
      return { page, close }
    }
    const seed = await open()
    await ready(seed.page)
    const seeded = position(await observe(seed.page))
    await seed.close()
    const { page: fast } = await open()
    await ready(fast)
    const { page: lagging } = await open({ holdInitial: true })
    await expect
      .poll(async () => (await observe(lagging)).pending[0], {
        timeout: 20_000,
      })
      .toBe(0)
    await call(lagging, `releaseOne`)
    await ready(lagging)
    const established = await observe(lagging)
    await call(lagging, `recordPublications`)
    await call(lagging, `holdCommitNotices`)

    const peerLabel = `peer:${plan.label}`
    if (plan.operation === `insert`)
      await pg.query(`INSERT INTO public.${table} VALUES ('target', $1, $2)`, [
        peerLabel,
        plan.retained,
      ])
    else
      await pg.query(
        `UPDATE public.${table} SET label = $1, extra = $2 WHERE id = 'target'`,
        [peerLabel, plan.retained],
      )
    await awaitLabel(fast, `target`, peerLabel)
    const response = await holdCompleteWrite(lagging)
    await call(fast, `arm`)
    await expect
      .poll(async () => (await observe(lagging)).holdsCurrentDurableNotice, {
        timeout: 20_000,
      })
      .toBe(true)
    const beforeCovered = await observe(lagging)
    const coveredError = await match(lagging, peerLabel)
    const afterCovered = await observe(lagging)
    const covered = {
      writes: response.writes,
      held: beforeCovered.holdsCurrentDurableNotice,
      before: snapshot(beforeCovered, response.end),
      after: snapshot(afterCovered, response.end),
      error: coveredError,
    }
    const establishedDelivery = {
      established: snapshot(established, seeded),
      resumed:
        established.requests[0]?.offset === seeded?.offset &&
        established.requests[0]?.handle === seeded?.handle,
      covered,
      cleanupErrors: errors,
    }
    type Snapshot = ReturnType<typeof snapshot>
    const continuation: {
      successor?: {
        writes: typeof response.writes
        startsAtCovered: boolean
        after: Snapshot
        error?: string
        invalidWaits?: Array<string | undefined>
      }
      released: boolean
      afterRelease?: Snapshot
      reopenedAtHead: boolean
      reopenedFromCache: boolean
      reopened?: Snapshot
      fullSnapshotBeforeSuccessor: boolean
      progressError?: string
    } = {
      released: false,
      reopenedAtHead: false,
      reopenedFromCache: false,
      fullSnapshotBeforeSuccessor: afterCovered.requests.some(
        ({ offset }) => offset === `-1`,
      ),
    }
    if (coveredError || afterCovered.error || afterCovered.sourceErrors.length)
      return { ...establishedDelivery, ...continuation }

    try {
      const nextLabel =
        plan.successor === `invalid`
          ? `must not publish`
          : `successor:${plan.label}`
      await pg.query(
        `UPDATE public.${table} SET label = $1 WHERE id = 'target'`,
        [nextLabel],
      )
      const successor = await holdCompleteWrite(lagging)
      const invalidWaits =
        plan.successor === `invalid`
          ? await lagging.evaluate(() =>
              window.__electricSourcePrefix!.releaseInvalidUpdate(),
            )
          : undefined
      const successorError =
        plan.successor === `valid` ? await match(lagging, nextLabel) : undefined
      if (plan.successor === `invalid` && invalidWaits?.every(Boolean))
        await expect
          .poll(async () => position(await observe(lagging))?.kind, {
            timeout: 15_000,
          })
          .toBe(`reset`)
          .catch(() => undefined)
      const afterSuccessor = await observe(lagging)
      continuation.successor = {
        writes: successor.writes,
        startsAtCovered:
          successor.request?.offset === response.end.offset &&
          successor.request?.handle === response.end.handle,
        after: snapshot(afterSuccessor, successor.end),
        error: successorError,
        invalidWaits,
      }
      continuation.fullSnapshotBeforeSuccessor ||= afterSuccessor.requests.some(
        ({ offset }) => offset === `-1`,
      )
      if (
        plan.successor === `valid` &&
        !successorError &&
        !afterSuccessor.error &&
        !afterSuccessor.sourceErrors.length
      ) {
        continuation.released =
          ((await call(lagging, `releaseCommitNotices`)) as number) > 0
        // A later peer publication crosses the same receiving path. This lets
        // the kept subscriber observe the old notice and the new peer write.
        await holdCompleteWrite(fast)
        await call(fast, `releaseOne`)
        await awaitLabel(fast, `target`, nextLabel)
        await pg.query(
          `UPDATE public.${table} SET label = 'after notice' WHERE id = 'anchor'`,
        )
        const next = await holdCompleteWrite(fast)
        const end = next.end
        await call(fast, `releaseOne`)
        await awaitLabel(fast, `anchor`, `after notice`)
        await awaitLabel(lagging, `anchor`, `after notice`).catch(
          () => undefined,
        )
        continuation.afterRelease = snapshot(await observe(lagging), end)
        const fresh = await open({ holdFetch: true, holdInitial: true })
        await expect
          .poll(async () => (await observe(fresh.page)).requests.length, {
            timeout: 20_000,
          })
          .toBeGreaterThan(0)
        const { requests } = await observe(fresh.page)
        const first = requests[0]
        continuation.reopenedAtHead = Boolean(
          end.offset &&
          end.handle &&
          first?.offset === end.offset &&
          first.handle === end.handle,
        )
        await call(fresh.page, `releaseFetch`)
        await expect
          .poll(async () => (await observe(fresh.page)).pending.length, {
            timeout: 20_000,
          })
          .toBeGreaterThan(0)
        const received = await observe(fresh.page)
        const resumeRequest = received.pendingRequests[0]
        continuation.reopenedFromCache =
          received.pending[0] === 0 &&
          received.pendingComplete[0] === true &&
          resumeRequest?.offset === end.offset &&
          resumeRequest?.handle === end.handle
        await call(fresh.page, `releaseOne`)
        await ready(fresh.page).catch(() => undefined)
        continuation.reopened = snapshot(await observe(fresh.page), end)
      }
    } catch (error) {
      // A later wait must not erase rows or errors already observed.
      continuation.progressError = String(error)
    }
    return { ...establishedDelivery, ...continuation }
  }, cleanup)
}
