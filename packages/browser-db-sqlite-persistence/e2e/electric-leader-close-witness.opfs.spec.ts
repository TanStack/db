/**
 * The receiving witness for the source receipt law when seven live Electric
 * Collections share each tab's OPFS handle. The crossing Collection runs the
 * fixed leader-close history in electric-leader-close-driver.ts: the leader
 * closes after SQLite commits the crossing row and before it answers. Six
 * auxiliary Collections, eager and on-demand, stream their own tables over
 * the same handle through that close.
 *
 * PostgreSQL rows supply every expected result. After takeover the crossing
 * Collection and its live query keep the row, remain ready, and record one
 * applied transaction ID. Each auxiliary Collection stays ready with no
 * health error and then publishes its later source row. Playwright cannot
 * load oracleProperty, so this spec is a fixed receiving witness; other
 * browser engines and Collection counts remain outside it.
 */
import { test } from '@playwright/test'
import { oracleRoute } from '../../db/tests/oracle-config'
import { runHistory } from './electric-leader-close-driver'

test('seven live Electric Collections remain ready through normal leader close', async ({
  context,
}) => {
  oracleRoute(`fixed history`)
  await runHistory(context, true)
})
