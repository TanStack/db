// Run the draft owners and the transaction checks that receive their patches.
import { mergeConfig } from 'vitest/config'
import config from './vite.config'

export default mergeConfig(config, {
  test: {
    include: [
      `proxy*oracle*.test.ts`,
      `flat-change-tracking-oracle.property.test.ts`,
      `optimistic-transaction-oracle.property.test.ts`,
      `local-only-direct-write-oracle.test.ts`,
      `optimistic-history-oracle.property.test.ts`,
    ],
  },
})
