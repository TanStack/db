/** Real Chromium, OPFS and PostgreSQL receiving paths for Electric. */
import { expect, test } from '@playwright/test'
import { oracleRoute } from '../../db/tests/oracle-config'
import {
  runElectricSourcePrefix,
  sourcePrefixCellName,
  sourcePrefixCells,
} from './electric-source-prefix-driver'
import {
  peerDeletionSchedules,
  runElectricCoveredDeletion,
} from './electric-peer-deletion-driver'
import {
  interleavedElectricSchedules,
  runInterleavedElectricPublication,
} from './electric-interleaved-delivery-driver'

for (const cell of sourcePrefixCells) {
  test(sourcePrefixCellName(cell), async ({ context }) => {
    oracleRoute(`case`)
    const result = await runElectricSourcePrefix(
      context,
      `/e2e/electric-source-prefix.opfs.html`,
      cell,
    )
    expect(result.cleanupErrors).toEqual([])
  })
}

for (const schedule of peerDeletionSchedules) {
  const peerDeletesFirst = schedule === peerDeletionSchedules[0]
  test(`a persisted Electric resume catches up when the peer deletes ${peerDeletesFirst ? `before` : `after`} delivery of an older partial update`, async ({
    context,
  }) => {
    oracleRoute(`case`)
    await runElectricCoveredDeletion(
      context,
      `/e2e/electric-source-prefix.opfs.html`,
      { schedule },
    )
  })
}

for (const schedule of interleavedElectricSchedules) {
  test(`keeps interleaved Electric publication ordered through ${schedule}`, async ({
    context,
  }) => {
    oracleRoute(`case`)
    await runInterleavedElectricPublication(
      context,
      `/e2e/electric-source-prefix.opfs.html`,
      `/electric/v1/shape`,
      { schedule },
    )
  })
}
