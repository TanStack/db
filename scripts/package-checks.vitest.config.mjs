import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['scripts/package-checks/*oracle*.test.js'],
    environment: 'node',
    maxWorkers: 2,
    coverage: { enabled: false },
    server: { deps: { inline: ['@tanstack/oracles'] } },
  },
})
