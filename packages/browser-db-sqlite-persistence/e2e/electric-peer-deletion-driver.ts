/** Real receiving history for exact covered partial updates after a peer delete. */
import { expect } from '@playwright/test'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { makePgClient } from '../../db-collection-e2e/support/global-setup'
import { requiredBrowserObservations } from '../tests/browser-required-observations'
import { sourceHeadViolation } from '../tests/electric-convergence-oracle'
import type { BrowserContext, Page } from '@playwright/test'
import type {} from './electric-source-prefix.opfs'

const observe = (page: Page) =>
  page.evaluate(() => window.__electricSourcePrefix!.observe())
const rowIds = async (page: Page) =>
  (await observe(page)).rows.map(({ id }) => id)

export const peerDeletionSchedules = [
  `peer deletion before a covered partial callback`,
  `peer deletion after an ordinary partial callback`,
] as const
export type PeerDeletionSchedule = (typeof peerDeletionSchedules)[number]

export async function runElectricCoveredDeletion(
  context: BrowserContext,
  pageUrl: string,
  history: {
    schedule: PeerDeletionSchedule
    tag?: string
    // Wrong-subject control: the lagging adapter omits its ordinary patch.
    omitOrdinaryUpdate?: boolean
  },
  compare: <T>(checkpoint: string, judge: () => T) => T = (
    _checkpoint,
    judge,
  ) => judge(),
) {
  const peerDeletesFirst = history.schedule === peerDeletionSchedules[0]
  const updated = history.tag ? `updated-${history.tag}` : `updated`
  const successor = history.tag
    ? `through-lagging-stream-${history.tag}`
    : `through-lagging-stream`
  const reach = requiredBrowserObservations(
    `browser.electric-resumed-partial-after-peer-delete.opfs`,
    [
      `real persisted resume requested`,
      `same-row partial SDK update held`,
      peerDeletesFirst
        ? `peer applied the same update endpoint`
        : `lagging source applied the partial update while the peer response was held`,
      peerDeletesFirst
        ? `peer deletion applied before SDK update delivery`
        : `SDK update applied before peer deletion`,
      `resumed source judged after delivery`,
    ],
    { replaying: false },
  )
  reach.beginHistory()
  const token = crypto.randomUUID().replaceAll(`-`, ``).slice(0, 12)
  const table = `electric_lagging_${token}`
  const url = `${pageUrl}?${new URLSearchParams({
    table,
    collectionId: table,
    databaseId: table,
    includeExtra: `true`,
  })}`
  const pg = makePgClient()
  const pages: Array<Page> = []
  const diagnostics: Array<unknown> = []
  const cleanupErrors: Array<unknown> = []
  let primary: { error: unknown } | undefined
  const close = async (page: Page) => {
    if (page.isClosed()) return
    await withOracleCleanup(async () => {
      const failures = await page.evaluate(
        () => window.__electricSourcePrefix?.cleanup() ?? [],
      )
      cleanupErrors.push(...failures.map((message) => new Error(message)))
    }, [() => page.close()])
  }
  await pg.connect()
  try {
    await pg.query(
      `CREATE TABLE public.${table} (id TEXT PRIMARY KEY, label TEXT NOT NULL, extra TEXT NOT NULL)`,
    )
    await pg.query(
      `INSERT INTO public.${table} VALUES ('anchor', 'anchor', 'retained'), ('target', 'old', 'retained')`,
    )
    const open = async (hold: boolean) => {
      const page = await context.newPage()
      pages.push(page)
      page.on(`pageerror`, (error) => diagnostics.push(error))
      await page.goto(
        `${url}&${new URLSearchParams({
          holdInitial: String(hold),
          ...(hold && history.omitOrdinaryUpdate ? { omitLabel: updated } : {}),
        })}`,
      )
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
      return page
    }
    const a = await open(false)
    await expect
      .poll(async () => (await observe(a)).status, { timeout: 30_000 })
      .toBe(`ready`)
    const baseline = await observe(a)
    expect(baseline.durableRows).toEqual([
      { id: `anchor`, label: `anchor`, extra: `retained` },
      { id: `target`, label: `old`, extra: `retained` },
    ])
    const { resume } = baseline
    expect(resume).toMatchObject({ kind: `resume` })
    const position = resume as { handle: string; offset: string }
    expect(position.offset).not.toBe(`-1`)
    const b = await open(true)
    await expect
      .poll(async () => (await observe(b)).requests[0], { timeout: 30_000 })
      .toEqual({ handle: position.handle, offset: position.offset })
    reach.reach(`real persisted resume requested`)

    // Finish B's initial empty resume before A advances the shared cursor.
    // Otherwise the empty transaction races the first authored update.
    await expect
      .poll(async () => (await observe(b)).pending[0], { timeout: 30_000 })
      .toBe(0)
    await b.evaluate(() => window.__electricSourcePrefix!.releaseOne())
    await expect
      .poll(async () => (await observe(b)).status, { timeout: 30_000 })
      .toBe(`ready`)

    const waitForChange = async (page: Page = b) => {
      await expect
        .poll(
          async () => {
            const state = await observe(page)
            if (state.pending[0] === 0)
              await page.evaluate(() =>
                window.__electricSourcePrefix!.releaseOne(),
              )
            return (await observe(page)).pendingChanges[0]?.[0]
          },
          { timeout: 30_000 },
        )
        .toBeDefined()
      return (await observe(page)).pendingChanges[0]![0]!
    }
    // B must apply the ordinary patch before A can supply its matching row.
    if (!peerDeletesFirst)
      await a.evaluate(() => window.__electricSourcePrefix!.arm())
    await pg.query(
      `UPDATE public.${table} SET label = $1 WHERE id = 'target'`,
      [updated],
    )
    if (peerDeletesFirst)
      await expect
        .poll(
          async () =>
            (await observe(a)).rows.find(({ id }) => id === `target`)?.label,
          { timeout: 30_000 },
        )
        .toBe(updated)
    expect(await waitForChange()).toEqual({
      operation: `update`,
      values: { id: `target`, label: updated },
    })
    reach.reach(`same-row partial SDK update held`)
    const updateEndpoint = (await observe(b)).pendingOffsets[0]
    expect(updateEndpoint).toEqual(expect.any(String))
    if (peerDeletesFirst) {
      await expect
        .poll(async () => (await observe(a)).resume, { timeout: 30_000 })
        .toMatchObject({
          kind: `resume`,
          handle: position.handle,
          offset: updateEndpoint,
        })
      await expect
        .poll(
          async () =>
            (await observe(b)).rows.find(({ id }) => id === `target`)?.label,
          { timeout: 30_000 },
        )
        .toBe(updated)
      expect((await observe(b)).pendingOffsets[0]).toBe(updateEndpoint)
      reach.reach(`peer applied the same update endpoint`)
    } else {
      expect(await waitForChange(a)).toEqual({
        operation: `update`,
        values: { id: `target`, label: updated },
      })
      expect((await observe(b)).baseRows).toContainEqual({
        id: `target`,
        label: `old`,
        extra: `retained`,
      })
    }
    const release = (change: string | { id: string; operation: `delete` }) =>
      b
        .evaluate(
          (expected) =>
            window.__electricSourcePrefix!.releaseMatchingWrite(expected),
          change,
        )
        .then(
          () => undefined,
          (error: unknown) => String(error),
        )
    if (!peerDeletesFirst) {
      const error = await release(updated)
      const applied = await observe(b)
      compare(`ordinary update keeps the retained field`, () => {
        expect(error).toBeUndefined()
        expect(applied.error).toBeUndefined()
        expect(applied.durableRows).toContainEqual({
          id: `target`,
          label: updated,
          extra: `retained`,
        })
        expect(applied.baseRows).toContainEqual({
          id: `target`,
          label: updated,
          extra: `retained`,
        })
      })
      reach.reach(
        `lagging source applied the partial update while the peer response was held`,
      )
      reach.reach(`SDK update applied before peer deletion`)
      await a.evaluate(() =>
        window.__electricSourcePrefix!.releaseAndContinue(),
      )
    }
    await pg.query(`DELETE FROM public.${table} WHERE id = 'target'`)
    await expect.poll(() => rowIds(a), { timeout: 30_000 }).toEqual([`anchor`])
    await expect.poll(() => rowIds(b), { timeout: 30_000 }).toEqual([`anchor`])
    const peerHead = (await observe(a)).resume
    expect(peerHead).toMatchObject({
      kind: `resume`,
      handle: position.handle,
    })
    if (peerDeletesFirst) {
      reach.reach(`peer deletion applied before SDK update delivery`)
      // A covered callback acknowledges the source change without needing
      // an additional storage transaction or a subsequent provider reply.
      const error = await release(updated)
      const afterUpdate = await observe(b)
      compare(`covered partial callback preserves the peer deletion`, () => {
        expect(error).toBeUndefined()
        expect(afterUpdate.error).toBeUndefined()
        expect(afterUpdate.rows).toEqual([
          { id: `anchor`, label: `anchor`, extra: `retained` },
        ])
        expect(afterUpdate.durableRows).toEqual(afterUpdate.rows)
        expect(afterUpdate.resume).toMatchObject({
          kind: `resume`,
          handle: position.handle,
          offset: (peerHead as { offset: string }).offset,
        })
      })
    }
    if (!(await observe(b)).error) {
      expect(await waitForChange()).toMatchObject({
        operation: `delete`,
        values: { id: `target` },
      })
      const error = await release({ id: `target`, operation: `delete` })
      compare(`lagging stream acknowledges the covered delete`, () =>
        expect(error).toBeUndefined(),
      )
    }
    if (!(await observe(b)).error) {
      // Only B receives this next source write over HTTP. A can learn it
      // from the persisted peer notice, so empty successful commits in B
      // cannot satisfy the source-head comparison.
      await a.evaluate(() => window.__electricSourcePrefix!.arm())
      await pg.query(
        `UPDATE public.${table} SET label = $1 WHERE id = 'anchor'`,
        [successor],
      )
      expect(await waitForChange()).toMatchObject({
        operation: `update`,
        values: { id: `anchor`, label: successor },
      })
      const error = await release(successor)
      compare(`lagging stream acknowledges the new write`, () =>
        expect(error).toBeUndefined(),
      )
      await expect
        .poll(async () => (await observe(a)).rows, {
          timeout: 30_000,
        })
        .toEqual([{ id: `anchor`, label: successor, extra: `retained` }])
        .catch(() => undefined)
    }

    const source = await pg.query<{ id: string; label: string; extra: string }>(
      `SELECT id, label, extra FROM public.${table} ORDER BY id`,
    )
    const states = await Promise.all([observe(a), observe(b)])
    // The proposed shortcut must keep the original resumed HTTP stream.
    // A full snapshot could produce the right final rows with extra work.
    compare(`resumed source catches up through the same stream`, () => {
      expect(
        states[1].requests.every(
          ({ handle, offset }) => handle === position.handle && offset !== `-1`,
        ),
      ).toBe(true)
      expect(
        sourceHeadViolation(source.rows, {
          durableRows: states[1].durableRows,
          tabs: states,
        }),
      ).toBeUndefined()
    })
    reach.reach(`resumed source judged after delivery`)
    console.info(
      `Electric resume receiving reach`,
      Object.fromEntries(reach.counts()),
    )
    reach.assertReached()
  } catch (error) {
    primary = { error }
    for (const page of pages) {
      if (!page.isClosed()) {
        try {
          diagnostics.push(await observe(page))
        } catch (diagnosticError) {
          diagnostics.push(diagnosticError)
        }
      }
    }
  } finally {
    for (const page of [...pages].reverse()) {
      try {
        await close(page)
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    try {
      await pg.query(`DROP TABLE IF EXISTS public.${table}`)
    } catch (error) {
      cleanupErrors.push(error)
    }
    try {
      await pg.end()
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  if (primary && !cleanupErrors.length) throw primary.error
  if (primary)
    throw new AggregateError(
      [primary.error, ...cleanupErrors],
      `Electric peer deletion failed; snapshots=${JSON.stringify(diagnostics)}`,
      { cause: primary.error },
    )
  if (cleanupErrors.length)
    throw new AggregateError(
      cleanupErrors,
      `Electric peer deletion cleanup failed`,
    )
  expect(diagnostics).toEqual([])
  return [...reach.counts()].map(([state]) => state)
}
