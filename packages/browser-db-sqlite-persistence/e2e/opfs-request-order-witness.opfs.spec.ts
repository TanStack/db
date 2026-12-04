/**
 * Chromium checkpoint for the OPFS request-order oracle. The page runs every
 * fixed example in `tests/opfs-request-order-oracle.ts` against real OPFS and
 * publishes each history's observation and violation. A failure before the
 * checkpoint stays distinct from a law violation.
 */
import { expect, test } from '@playwright/test'
import { requestOrderExamples } from '../tests/opfs-request-order-oracle'
import { oracleRoute } from '../../db/tests/oracle-config'
import type { OPFSRequestOrderResult } from './opfs-request-order.opfs'

// The page's comparison of each fixed history's settlements with the model: no history may report a violation.
function expectRequestOrderLawsHold(result: {
  results: ReadonlyArray<{ history: unknown; violation?: unknown }>
}): void {
  expect(result.results).toHaveLength(requestOrderExamples.length)
  expect(
    result.results
      .filter(({ violation }) => violation !== undefined)
      .map(({ history, violation }) => ({ history, violation })),
  ).toEqual([])
}

test(`real Chromium OPFS connection answers requests in order and closes after them`, async ({
  page,
}) => {
  oracleRoute(`fixed history`)
  test.setTimeout(120_000)
  const pageErrors: Array<string> = []
  page.on(`pageerror`, (error) => pageErrors.push(error.message))
  await page.goto(`/e2e/opfs-request-order.opfs.html`)
  await page.waitForFunction(
    () => window.__tanstackOPFSRequestOrderOracle !== undefined,
    undefined,
    { timeout: 110_000 },
  )
  const result: OPFSRequestOrderResult = await page.evaluate(
    () => window.__tanstackOPFSRequestOrderOracle!,
  )
  expect(pageErrors).toEqual([])
  expect(result.status).toBe(`complete`)
  if (result.status !== `complete`) return
  expectRequestOrderLawsHold(result)
})

test('two Chromium tabs complete concurrent OPFS schema setup and preserve both writes', async ({
  context,
  page,
}) => {
  oracleRoute('fixed history')
  const peer = await context.newPage()
  const tabs = [page, peer]
  for (const tab of tabs) {
    await tab.goto('/e2e/opfs-concurrent-startup.html')
    await tab.waitForFunction(
      () => window.runConcurrentOPFSStartup !== undefined,
    )
  }

  for (const tables of [8, 16]) {
    const databaseName =
      'startup-' + crypto.randomUUID().slice(0, 8) + '.sqlite'
    await Promise.all(
      tabs.map((tab, index) =>
        tab.evaluate(
          ({ name, writer, tables }) =>
            window.runConcurrentOPFSStartup!(name, writer, tables),
          { name: databaseName, writer: index, tables },
        ),
      ),
    )
    const rows = await page.evaluate(
      ({ name, tables }) => window.readConcurrentOPFSRows!(name, tables),
      { name: databaseName, tables },
    )
    expect(rows).toEqual(Array.from({ length: tables }, () => [0, 1]))
  }
})
