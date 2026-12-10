/**
 * The source-prefix receiver checks #2281 through the installed SDK against
 * PostgreSQL in Chromium OPFS. The thirty histories vary row membership,
 * peer advancement and drain, durable provenance, and caller positions.
 */
import { expect } from '@playwright/test'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { makePgClient } from '../../db-collection-e2e/support/global-setup'
import { sourceHeadViolation } from '../tests/electric-convergence-oracle'
import { requiredBrowserObservations } from '../tests/browser-required-observations'
import type { BrowserContext, Page } from '@playwright/test'
import type {} from './electric-source-prefix.opfs'

type SourcePrefixCell = {
  present: boolean
  advance: `empty` | `disjoint`
  drain: boolean
  legacy: boolean
  callerCursor: `none` | `initial-offset` | `handle` | `resume` | `now`
  interrupted?: boolean
  // Wrong-observation control: a later fallback cannot repair the first cut.
  wrongFinalFirstRequest?: boolean
}
export const sourcePrefixCells: Array<SourcePrefixCell> = [true, false]
  .flatMap((present) =>
    ([`empty`, `disjoint`] as const).flatMap((advance) =>
      [false, true].map((drain) => ({
        present,
        advance,
        drain,
        legacy: false,
        callerCursor: `none` as const,
      })),
    ),
  )
  .concat(
    [true, false].map((present) => ({
      present,
      advance: `disjoint` as const,
      drain: false,
      legacy: true,
      callerCursor: `none` as const,
    })),
  )
// Repeat the legal explicit resumed position over both membership failures
// and both current/legacy evidence. Initial-offset and handle-only options
// request a complete snapshot and supply the distinguishing neighbors.
sourcePrefixCells.push(
  ...([`resume`, `now`] as const).flatMap((callerCursor) =>
    [true, false].flatMap((present) =>
      [false, true].map((legacy): SourcePrefixCell => ({
        present,
        advance: `disjoint`,
        drain: false,
        legacy,
        callerCursor,
      })),
    ),
  ),
  ...([`initial-offset`, `handle`] as const).map(
    (callerCursor): SourcePrefixCell => ({
      present: true,
      advance: `disjoint`,
      drain: false,
      legacy: false,
      callerCursor,
    }),
  ),
)
// Interrupt recovery before the first SDK response can publish its snapshot.
// The real eager adapter durably records reset; numeric/now positions cannot
// turn that marker into a certified baseline. The other forms are controls.
sourcePrefixCells.push(
  ...([`none`, `initial-offset`, `handle`, `resume`, `now`] as const).flatMap(
    (callerCursor) =>
      [true, false].map((present): SourcePrefixCell => ({
        present,
        advance: `disjoint`,
        drain: false,
        legacy: false,
        callerCursor,
        interrupted: true,
      })),
  ),
)

export const sourcePrefixCellName = (cell: SourcePrefixCell) =>
  `recovers ${cell.present ? `lost` : `resurrected`} rows after ${cell.advance} advancement${cell.drain ? ` with peer drain` : ``}${cell.legacy ? ` from legacy progress` : ``}${cell.callerCursor !== `none` ? ` with explicit ${cell.callerCursor}` : ``}${cell.interrupted ? ` after interrupted recovery` : ``}`

export function sourcePrefixCuts(cell: SourcePrefixCell) {
  return [
    `held earlier SDK response`,
    cell.drain
      ? `peer drained to the source head`
      : `prior incompatible cache established`,
    `later advancement applied`,
    `reopened source compared`,
    ...(cell.drain ? [] : [`cached rows visible before replacement`]),
    ...(cell.interrupted
      ? [
          `interrupted recovery reset persisted`,
          `reset survived cleanup`,
          `final recovery first request overrides the caller position`,
        ]
      : []),
    ...(cell.callerCursor === `none`
      ? []
      : [`explicit ${cell.callerCursor} supplied at recovery`]),
  ]
}

const observe = (page: Page) =>
  page.evaluate(() => window.__electricSourcePrefix!.observe())
const rowIds = async (page: Page) =>
  (await observe(page)).rows.map(({ id }) => id)
const resetKind = (resume: unknown) =>
  resume && typeof resume === `object` && `kind` in resume
    ? resume.kind
    : undefined

const ready = async (page: Page) => {
  await expect
    .poll(async () => (await observe(page)).status, { timeout: 30_000 })
    .toBe(`ready`)
  if ((await observe(page)).requests[0]?.offset === `-1`)
    await expect
      .poll(async () => (await observe(page)).commits, { timeout: 30_000 })
      .toBeGreaterThan(0)
}

export async function runElectricSourcePrefix(
  context: BrowserContext,
  pageUrl: string,
  cell: SourcePrefixCell,
  compare: (checkpoint: string, judge: () => Promise<void>) => Promise<void> = (
    _checkpoint,
    judge,
  ) => judge(),
) {
  const reach = requiredBrowserObservations(
    `browser.electric-source-prefix.opfs`,
    sourcePrefixCuts(cell),
    { replaying: false },
  )
  reach.beginHistory()
  let finalReopened: Page | undefined
  const observe = async (page: Page) => {
    const sample = await page.evaluate(() =>
      window.__electricSourcePrefix!.observe(),
    )
    return cell.wrongFinalFirstRequest && page === finalReopened
      ? {
          ...sample,
          requests: sample.requests.map((request, index) =>
            index === 0 ? { ...request, offset: `now` } : request,
          ),
        }
      : sample
  }
  const token = crypto.randomUUID().replaceAll(`-`, ``).slice(0, 12)
  const table = `electric_prefix_${token}`
  const collectionId = `prefix-${token}`
  const parameters = new URLSearchParams({
    table,
    collectionId,
    databaseId: collectionId,
  })
  const url = `${pageUrl}?${parameters}`
  const pg = makePgClient()
  const pages: Array<Page> = []
  const diagnostics: Array<string> = []
  const cleanupErrors: Array<unknown> = []
  const close = async (page: Page) => {
    if (page.isClosed()) return
    await withOracleCleanup(async () => {
      const failures = await page.evaluate(
        () => window.__electricSourcePrefix?.cleanup() ?? [],
      )
      cleanupErrors.push(...failures.map((message) => new Error(message)))
    }, [() => page.close()])
  }
  let primary: unknown
  let connected = false
  try {
    await pg.connect()
    connected = true
    await pg.query(
      `CREATE TABLE public.${table} (id TEXT PRIMARY KEY, label TEXT NOT NULL)`,
    )
    await pg.query(`INSERT INTO public.${table} VALUES ('anchor', 'anchor')`)
    if (cell.present)
      await pg.query(`INSERT INTO public.${table} VALUES ('target', 'old')`)
    const open = async (
      callerPosition: Record<string, string> = {},
      holdInitial = false,
    ) => {
      const page = await context.newPage()
      pages.push(page)
      page.on(`pageerror`, (error) => diagnostics.push(error.message))
      await page.goto(
        `${url}&${new URLSearchParams({
          ...callerPosition,
          ...(holdInitial ? { holdInitial: `true` } : {}),
        })}`,
      )
      await page.waitForFunction(
        () =>
          window.__electricSourcePrefix || window.__electricSourcePrefixFailure,
        undefined,
        { polling: 50, timeout: 45_000 },
      )
      const failure = await page.evaluate(
        () => window.__electricSourcePrefixFailure,
      )
      if (failure) throw new Error(failure)
      return page
    }
    const a = await open()
    await ready(a)
    const b = await open()
    await ready(b)
    await b.evaluate(() => window.__electricSourcePrefix!.arm())
    // The first change reverses membership; the second restores it. A has
    // already applied the first before the second is issued to PostgreSQL.
    if (cell.present)
      await pg.query(`DELETE FROM public.${table} WHERE id = 'target'`)
    else await pg.query(`INSERT INTO public.${table} VALUES ('target', 'old')`)
    await expect
      .poll(() => rowIds(a), { timeout: 30_000 })
      .toEqual(cell.present ? [`anchor`] : [`anchor`, `target`])
    // Empty long-poll responses can precede the row response. Deliver those
    // without releasing the first actual changed-row response.
    await expect
      .poll(
        async () => {
          const state = await observe(b)
          if (state.pending[0] === 0)
            await b.evaluate(() => window.__electricSourcePrefix!.releaseOne())
          return (await observe(b)).pending[0] ?? 0
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0)
    reach.reach(`held earlier SDK response`)
    if (cell.present)
      await pg.query(`INSERT INTO public.${table} VALUES ('target', 'new')`)
    else await pg.query(`DELETE FROM public.${table} WHERE id = 'target'`)
    await expect
      .poll(() => rowIds(a), { timeout: 30_000 })
      .toEqual(cell.present ? [`anchor`, `target`] : [`anchor`])
    if (cell.advance === `disjoint`) {
      await pg.query(
        `UPDATE public.${table} SET label = 'advanced' WHERE id = 'anchor'`,
      )
      await expect
        .poll(
          async () =>
            (await observe(a)).rows.find(({ id }) => id === `anchor`)?.label,
          { timeout: 30_000 },
        )
        .toBe(`advanced`)
    } else {
      // Ask the real server for a non-live catch-up response on A's next
      // SDK request. A received empty provider response is the premise.
      await a.evaluate(() => {
        window.__electricSourcePrefix!.arm()
        window.__electricSourcePrefix!.refresh()
      })
      await expect
        .poll(
          async () => {
            const state = await observe(a)
            return state.pending[0] === 0 && state.pendingComplete[0]
          },
          {
            timeout: 70_000,
          },
        )
        .toBe(true)
      const empty = await observe(a)
      await a.evaluate(() => window.__electricSourcePrefix!.releaseOne())
      await expect
        .poll(
          async () =>
            (await observe(a)).requests
              .slice(empty.requests.length)
              .some(
                (request) =>
                  request.offset === empty.pendingOffsets[0] &&
                  request.handle === empty.pendingHandles[0],
              ),
          { timeout: 30_000 },
        )
        .toBe(true)
    }
    reach.reach(`later advancement applied`)
    if (cell.drain) {
      await b.evaluate(
        (present) => window.__electricSourcePrefix!.drainMembership(present),
        cell.present,
      )
      await expect
        .poll(async () => (await observe(a)).durableRows.map(({ id }) => id), {
          timeout: 30_000,
        })
        .toEqual(cell.present ? [`anchor`, `target`] : [`anchor`])
      expect((await observe(b)).baseRows).toEqual(
        (await observe(a)).durableRows,
      )
      reach.reach(`peer drained to the source head`)
    }
    await close(b)
    if (!cell.drain) {
      await a.evaluate((present) => {
        window.__electricSourcePrefix!.arm()
        return window.__electricSourcePrefix!.seedIncompatible(present)
      }, cell.present)
      const seeded = await observe(a)
      expect(seeded.compatible).toBe(false)
      expect(seeded.durableRows.map(({ id }) => id)).toEqual(
        cell.present ? [`anchor`] : [`anchor`, `target`],
      )
      reach.reach(`prior incompatible cache established`)
    }
    if (cell.legacy)
      await a.evaluate(() => window.__electricSourcePrefix!.legacy())
    const callerPosition: Record<string, string> = {}
    if (cell.callerCursor !== `none`) {
      const { resume } = await observe(a)
      if (
        !resume ||
        typeof resume !== `object` ||
        !(`offset` in resume) ||
        typeof resume.offset !== `string` ||
        !(`handle` in resume) ||
        typeof resume.handle !== `string`
      )
        throw new Error(`No complete real Electric position at recovery`)
      if (cell.callerCursor !== `initial-offset` && cell.callerCursor !== `now`)
        callerPosition.handle = resume.handle
      if (cell.callerCursor === `resume`) callerPosition.offset = resume.offset
      if (cell.callerCursor === `initial-offset`) callerPosition.offset = `-1`
      if (cell.callerCursor === `now`) callerPosition.offset = `now`
      reach.reach(`explicit ${cell.callerCursor} supplied at recovery`)
    }
    const cached = (await observe(a)).durableRows
    if (cell.interrupted) {
      // Preserve the real position above before recovery replaces its
      // resume record with reset. Hold A too, so an empty peer response
      // cannot overwrite that marker while this boundary is observed.
      await a.evaluate(() => window.__electricSourcePrefix!.arm())
      const pendingRecovery = await open({}, true)
      await expect
        .poll(async () => (await observe(pendingRecovery)).pending.length, {
          timeout: 30_000,
        })
        .toBeGreaterThan(0)
      await compare(`interrupted recovery before replacement`, async () => {
        await expect
          .poll(
            async () => resetKind((await observe(pendingRecovery)).resume),
            { timeout: 30_000 },
          )
          .toBe(`reset`)
        const beforeReplacement = await observe(pendingRecovery)
        expect(beforeReplacement.requests[0]?.offset).toBe(`-1`)
        expect(beforeReplacement.status).toBe(`loading`)
        await expect
          .poll(async () => (await observe(pendingRecovery)).baseRows)
          .toEqual(cached)
      })
      reach.reach(`interrupted recovery reset persisted`)
      await close(pendingRecovery)
      await compare(`interrupted recovery after cleanup`, async () => {
        const afterCleanup = await observe(a)
        expect(resetKind(afterCleanup.resume)).toBe(`reset`)
        expect(afterCleanup.durableRows).toEqual(cached)
      })
      reach.reach(`reset survived cleanup`)
    }
    const reopened = await open(callerPosition, !cell.drain)
    finalReopened = reopened
    if (!cell.drain) {
      // No replacement response has entered the SDK. The cache can supply
      // visible rows, but the source has yet to establish Collection readiness.
      await expect
        .poll(async () => (await observe(reopened)).pending.length, {
          timeout: 30_000,
        })
        .toBeGreaterThan(0)
      if (cell.interrupted) {
        await compare(
          `final interrupted recovery first SDK request`,
          async () => {
            expect((await observe(reopened)).requests[0]?.offset).toBe(`-1`)
          },
        )
        reach.reach(
          `final recovery first request overrides the caller position`,
        )
      }
      await compare(`cached rows before replacement`, async () => {
        expect((await observe(reopened)).status).toBe(`loading`)
        await expect
          .poll(async () => (await observe(reopened)).rows)
          .toEqual(cached)
      })
      reach.reach(`cached rows visible before replacement`)
      await reopened.evaluate(() =>
        window.__electricSourcePrefix!.releaseAndContinue(),
      )
    }
    // Source readiness follows an applied SDK receipt. The wrapper may
    // still propagate its notice to A, so poll the shared settled judgment.
    const source = await pg.query<{ id: string; label: string }>(
      `SELECT id, label FROM public.${table} ORDER BY id`,
    )
    await compare(`reopened source head`, async () => {
      await ready(reopened)
      await expect
        .poll(
          async () => {
            const states = await Promise.all([observe(a), observe(reopened)])
            return sourceHeadViolation(source.rows, {
              durableRows: states[1].durableRows,
              tabs: states.map(({ status, rows, error }) => ({
                status,
                rows,
                error,
              })),
            })
          },
          { timeout: 10_000 },
        )
        .toBeUndefined()
    })
    reach.reach(`reopened source compared`)
    reach.assertReached()
  } catch (error) {
    primary = error
    for (const page of pages) {
      if (!page.isClosed()) {
        try {
          diagnostics.push(JSON.stringify(await observe(page)))
        } catch (diagnosticError) {
          diagnostics.push(String(diagnosticError))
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
    if (connected) {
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
  }
  if (primary !== undefined && !cleanupErrors.length) throw primary
  if (primary !== undefined)
    throw new AggregateError(
      [primary, ...cleanupErrors],
      `Real prefix comparison failed; snapshots=${JSON.stringify(diagnostics)}`,
      { cause: primary },
    )
  if (cleanupErrors.length)
    throw new AggregateError(cleanupErrors, `Real prefix cleanup failed`)
  const cuts = [...reach.counts()]
    .filter(([, count]) => count > 0)
    .map(([cut]) => cut)
  return { cuts, cleanupErrors: diagnostics }
}
