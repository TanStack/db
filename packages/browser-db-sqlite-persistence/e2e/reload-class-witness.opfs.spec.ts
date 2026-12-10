/**
 * Real Chromium OPFS exercises each fixed reload history in its own browser
 * context. The page reports the shared model's violations at the end of the
 * history. Separate contexts release any worker before the next history.
 */
import { expect, test } from '@playwright/test'
import { oracleRoute } from '../../db/tests/oracle-config'
import { fixedReloadHistories } from '../../db-sqlite-persistence-core/tests/reload-class-oracle'

for (const [name, history] of fixedReloadHistories) {
  test(`real Chromium OPFS reload: ${name}`, async ({ page }) => {
    oracleRoute(`fixed history`)
    test.setTimeout(120_000)
    const pageErrors: Array<string> = []
    page.on(`pageerror`, (error) => pageErrors.push(error.message))
    await page.goto(`/e2e/reload-class-oracle.opfs.html`)
    await page.waitForFunction(() => window.runReloadClassHistory !== undefined)
    const violations = await page.evaluate(
      (input) => window.runReloadClassHistory!(input),
      history,
    )
    expect(pageErrors).toEqual([])
    expect(violations).toEqual([])
  })
}
