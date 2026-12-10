import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), `..`)
// CI=true makes typescript-eslint infer single-run mode, which parses the
// file on disk instead of the text this test lints.
const eslint = new ESLint({
  cwd: root,
  overrideConfig: [
    {
      files: [`**/*.ts`, `**/*.tsx`],
      languageOptions: {
        parserOptions: { disallowAutomaticSingleRunInference: true },
      },
    },
  ],
})
const message =
  `Test modules register suites when imported. ` +
  `Move shared code to a side-effect-free support module.`

async function lint(code, filePath) {
  // Vitest may run from the scripts workspace; resolve against the repo root.
  const [{ messages }] = await eslint.lintText(code, {
    filePath: resolve(root, filePath),
  })
  return messages.map(({ ruleId, message: text }) => ({
    ruleId,
    message: text,
  }))
}

// The first lint builds a TypeScript program, which takes seconds on CI.
describe(`DB test-module import boundary`, { timeout: 60_000 }, () => {
  it.each([
    [
      `test runner`,
      `packages/db/tests/query/load-subset-replay-refinement-oracle.test.ts`,
    ],
    [
      `support module`,
      `packages/db/tests/query/load-subset-replay-refinement-oracle.ts`,
    ],
  ])(`rejects a test-module import from a %s`, async (_kind, filePath) => {
    expect(await lint(`import '../owner.test.js'`, filePath)).toEqual([
      {
        ruleId: `no-restricted-imports`,
        message: `'../owner.test.js' import is restricted from being used by a pattern. ${message}`,
      },
    ])
  })

  it(`permits a side-effect-free support import`, async () => {
    expect(
      await lint(
        `import '../owner-oracle.js'`,
        `packages/db/tests/query/load-subset-replay-refinement-oracle.test.ts`,
      ),
    ).toEqual([])
  })
})
