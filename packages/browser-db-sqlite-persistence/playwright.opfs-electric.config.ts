import { defineConfig } from '@playwright/test'
import opfsConfig from './playwright.opfs.config'

export default defineConfig({
  ...opfsConfig,
  testMatch: [
    `electric-source-prefix-witness.opfs.spec.ts`,
    `electric-resume-two-tab.opfs.spec.ts`,
    `electric-hydration-straddle.opfs.spec.ts`,
    `electric-immediate-reload.opfs.spec.ts`,
    `electric-leader-close.opfs.spec.ts`,
    `electric-leader-close-witness.opfs.spec.ts`,
  ],
  timeout: 180_000,
})
