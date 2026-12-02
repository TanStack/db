/** Runtime-preserving script for the native Chromium receiver. */
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// platform neutral deliberately preserves process.env.NODE_ENV at runtime.
// No define replaces it. An ordinary browser bundle's automatic environment
// substitution would erase the absent-process short-circuit distinction.
export const indexDiagnosticSubject = build({
  stdin: {
    contents: `import { receiveIndexDiagnostic } from './production-error-site-oracle.ts'; globalThis.receiveIndexDiagnostic = receiveIndexDiagnostic`,
    resolveDir: fileURLToPath(new URL('./', import.meta.url)),
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2022',
  alias: {
    '@tanstack/db-ivm': fileURLToPath(
      new URL('../../db-ivm/src/index.ts', import.meta.url),
    ),
  },
}).then(({ outputFiles }) => outputFiles[0]!.text)
