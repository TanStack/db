// Use the same six direct owners for the before and after proxy gap reports.
import { mergeConfig } from 'vitest/config'
import config from './vite.config'

export default mergeConfig(config, {
  test: {
    include: [
      `proxy*oracle*.test.ts`,
      `flat-change-tracking-oracle.property.test.ts`,
    ],
  },
})
