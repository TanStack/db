/**
 * A PostgreSQL row supplies the independent expected result. The installed
 * Electric SDK streams it into the follower's persisted Collection. The
 * leader closes after SQLite commits that row but before it answers. The
 * source receipt law predicts that the original Collection and mounted live
 * query keep the row, remain ready, and accept a later source row. The first
 * exact transaction ID appears once in SQLite's applied ledger.
 *
 * This fixed receiving history covers Chromium, OPFS, Web Locks,
 * BroadcastChannel, PostgreSQL, and Electric. The manual-source owner checks
 * the alternate before-durable and peer schedules. The seven-Collection
 * composition runs the same history in electric-leader-close-witness.opfs.spec.ts.
 * Other browser engines remain outside the witness.
 */
import { test } from '@playwright/test'
import { runHistory } from './electric-leader-close-driver'

test('Electric source Collection survives a committed, unanswered leader RPC', async ({
  context,
}) => runHistory(context))
