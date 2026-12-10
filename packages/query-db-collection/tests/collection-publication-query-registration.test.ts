/** Dynamic runtime registration must not become an empty static type suite. */
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, test } from 'vitest'
import buildConfig from '../vite.config'
import testConfig from '../vitest.config'

const oracleFile = `tests/collection-publication-query-oracle.test.ts`

test.each([
  { name: `normal test`, config: testConfig },
  { name: `build`, config: buildConfig },
])(
  `$name config keeps the publication oracle in runtime collection`,
  ({ config }) => {
    expect(config.test?.typecheck?.enabled).toBe(true)
    expect(config.test?.typecheck?.include).toContain(`tests/**/*.test.ts`)
    expect(config.test?.typecheck?.exclude).toContain(oracleFile)
    expect(config.test?.exclude).not.toContain(oracleFile)
  },
)

test(`the TypeScript program still includes the dynamic publication oracle`, () => {
  const errors: Array<ts.Diagnostic> = []
  const parsed = ts.getParsedCommandLineOfConfigFile(
    fileURLToPath(new URL(`../tsconfig.json`, import.meta.url)),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (error) => errors.push(error),
    },
  )
  expect(errors).toEqual([])
  expect(parsed?.errors).toEqual([])
  expect(parsed?.fileNames).toContain(
    fileURLToPath(
      new URL(`./collection-publication-query-oracle.test.ts`, import.meta.url),
    ),
  )
})
