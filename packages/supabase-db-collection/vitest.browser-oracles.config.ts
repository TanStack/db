import config from './vite.config.ts'

export default {
  ...config,
  test: {
    ...config.test,
    include: [`tests/eager-live-source-oracle.browser.test.ts`],
    exclude: [],
    coverage: { enabled: false },
    typecheck: { enabled: false },
  },
}
