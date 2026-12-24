/**
 * # What does an error say in development and in production?
 *
 * This oracle owns the message of every error TanStack DB throws or logs, in
 * development and in production builds, checked on `error.message`, the error's
 * class and fields, the console text, and the generated errors page. It owns
 * `src/errors.ts`, `src/error-message.ts`, the Effect `reportError`, and
 * `CollectionConfigBuilder.setWindow` and `recordSubsetError`.
 *
 * ```ts
 * new DuplicateKeyError(`a`).message
 *   // → its full text frozen in fixtures/error-messages.json, in development
 *   // → `TanStack DB error 16 (key="a"): https://tanstack.com/db/latest/docs/errors#error-16`, in production
 * new DuplicateKeyError(`a`) instanceof DuplicateKeyError // → true, with the same name and fields in both modes
 * new SchemaValidationError(type, issues).message          // → its development text, in both modes
 * ```
 *
 * TanStack DB ships full error messages to development builds and short code
 * lines to production builds. A maintainer decision on 2026-10-07 fixes the
 * production form and the switch:
 *
 * - **Development:** `error.message` is the full text it was before codes
 *   existed. `fixtures/error-messages.json` froze that text on `main`
 *   (`9e8ed9978`) for the sample inputs in `error-sample-arguments.ts`.
 * - **Production:** `error.message` is one line:
 *   `TanStack DB error <code>[ (<name>=<value>, ...)]: <docs URL>#error-<code>`.
 *   The code is a positive integer unique to the error class, and it never
 *   changes once assigned; `fixtures/error-codes.json` records every code.
 *   Each value is JSON, so a string cannot add a line or a fake pair. Every
 *   string, number, or `null` input that the full message shows, alone or in
 *   an array, also appears in the code line, so production logs keep keys and
 *   collection ids. Building the line never throws, whatever the inputs.
 * - **Full-text exception:** `SchemaValidationError` keeps its development
 *   message in production too. Its text is mostly the schema library's issue
 *   messages, which apps show to users, so a code would save little and lose
 *   the feedback (maintainer decision, 2026-10-07).
 * - **Both:** the class, its `name`, `instanceof`, and its extra fields are the
 *   same. The switch is an inline `process.env.NODE_ENV` check, so a production
 *   bundler drops the full text; a separate bundle check owns that.
 * - **Docs:** the freshly generated errors page has a heading for every code
 *   that names its class, and an HTML ID matching its production-message link.
 *   This oracle judges the actual generator's stdout. The ordinary
 *   `generate-error-docs.test.ts` also requires the committed page to match
 *   the current catalogs.
 *
 * - **Error sites:** code outside `errors.ts` also throws plain `Error`,
 *   `TypeError`, and `RangeError` values with library text. Each such site
 *   keeps its class and switches its message with the same check. Its
 *   development message is the template frozen on `main` in
 *   `fixtures/error-site-messages.json`, with its code: the literal text and
 *   the interpolated expressions, independent of formatting. The same
 *   expressions in the same scope give the same message for every input.
 *   Descriptor error 113 follows the same missing-client condition from source
 *   construction to query consumption; its new template is framework-neutral.
 *   Cache conflict 234 also names getKey/schema options after the maintainer's
 *   decision to reject incompatible local row behavior under one query identity.
 *   Every interpolated expression whose values production can show, or one of
 *   its sub-expressions, is passed to the code line. Plain objects, such as
 *   rows, never reach it (maintainer decision, 2026-10-07). `AggregateError` messages count too. A message built only
 *   from a caller's value, such as `new Error(String(error))`, is not a site.
 * - **Console messages:** a `console` call that reports a runtime failure is a
 *   site too and is coded the same way. A developer hint is development-only:
 *   it sits inside the erasable guard's branch, or after an early `return` on
 *   its negation, and its text is frozen in
 *   `fixtures/development-only-messages.json`. The bundle check proves that
 *   production drops every frozen hint (maintainer decision, 2026-10-08).
 *   The Effect receiver drives actual callback failures through both build
 *   modes and checks the console text and the original Error objects.
 *
 * The model is the frozen fixtures and the format above; nothing here reads
 * codes from `src/errors.ts`. The production path is every error class that the
 * public package entry exports, wherever it is defined, constructed directly
 * under `vi.stubEnv('NODE_ENV', ...)`. Errors that production code builds
 * elsewhere reach users through the same constructors. For error sites, the
 * observation is the source itself, read by `error-sites-oracle.ts`: a site cannot be
 * constructed alone, and the shared `codedMessage` is checked through the
 * classes.
 *
 * Limits: the sample inputs per class, and a fixed set of hostile inputs
 * substituted one argument at a time. Messages a caller passes to a base class
 * (`callerMessageClasses`) are the caller's text and stay unchanged in both
 * modes; every other exported class must have a code.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, vi } from 'vitest'
import fc from 'fast-check'
import * as Errors from '../src/index'
import { codedWarning } from '../src/error-message'
import { errorSampleArguments } from './error-sample-arguments'
import { exportedErrorClasses } from './production-error-messages-fixture'
import { findErrorSites } from './error-sites-oracle'
import { withErrorDocsFixture } from './generate-error-docs-fixture'
import { oracleProperty, violation } from './oracle-config.js'
import { flushPromises } from './utils.js'
import { withOracleCleanup } from './oracle-cleanup.js'
import { receiveInitialLoad } from './source-health-initial-load-driver.js'
import {
  checkInitialLoadSnapshot,
  modelInitialLoad,
} from './source-health-initial-load-oracle.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import {
  codesPath,
  expectCodesDocumented,
  sitesPath,
} from './production-error-messages-docs-oracle'
import type { InitialLoadTrace } from './source-health-initial-load-driver.js'
import type { InitialLoadHistory } from './source-health-initial-load-oracle.js'
import type { Observation, Verdict } from './oracle-config.js'

const testsDirectory = dirname(fileURLToPath(import.meta.url))
const devMessages: Record<string, Array<string>> = JSON.parse(
  readFileSync(resolve(testsDirectory, `fixtures/error-messages.json`), `utf8`),
)
const developmentOnlyPath = resolve(
  testsDirectory,
  `fixtures/development-only-messages.json`,
)
const docsUrl = `https://tanstack.com/db/latest/docs/errors`

/** The production line, as the decision states it. */
const productionLine = new RegExp(
  `^TanStack DB error (\\d+)(?: \\((.+)\\))?: ${docsUrl.replace(/[./]/g, `\\$&`)}#error-(\\d+)$`,
)

type ErrorConstructor = new (...args: Array<any>) => Error

/** Base classes whose message the caller supplies; they have no code. */
const callerMessageClasses = new Set([
  `TanStackDBError`,
  `NonRetriableError`,
  `CollectionConfigurationError`,
  `CollectionStateError`,
  `CollectionOperationError`,
  `MissingHandlerError`,
  `TransactionError`,
  `QueryBuilderError`,
  `QueryCompilationError`,
  `JoinError`,
  `GroupByError`,
  `StorageError`,
  `LocalStorageCollectionError`,
  `QueryOptimizerError`,
])

/** Classes whose production message is their full development message. */
const fullMessageClasses = new Set([`SchemaValidationError`])

/** Inputs that a careless formatter could throw on or break the line with. */
const hostileInputs: Array<unknown> = [
  Symbol(`s`),
  [Symbol(`s`)],
  Object.create(null),
  [Object.create(null)],
  null,
  1n,
  NaN,
  Infinity,
  undefined,
  `a\nb, c=d)`,
  `a\u2028b\u2029c`,
  [{ secret: `row` }],
  // JSON calls toJSON before any replacer, so these must never reach it.
  [{ toJSON: () => `secret-row` }],
  Object.assign([1], { toJSON: () => `secret-array` }),
  [1n],
  [undefined],
]

function construct(name: string, args: Array<unknown>, mode: string): Error {
  vi.stubEnv(`NODE_ENV`, mode)
  try {
    return new (Errors as unknown as Record<string, ErrorConstructor>)[name]!(
      ...args,
    )
  } finally {
    vi.unstubAllEnvs()
  }
}

/** Fields other than `message` and `stack`, for the both-modes comparison. */
function shape(error: Error) {
  const {
    message: _message,
    stack: _stack,
    ...fields
  } = Object.fromEntries(Object.entries(error))
  return { constructor: error.constructor, name: error.name, fields }
}

/** The JSON of each string, number, or `null` input the full message shows. */
function shownInputs(args: Array<unknown>, devMessage: string): Array<string> {
  return args
    .flatMap((arg) => (Array.isArray(arg) ? arg : [arg]))
    .filter(
      (arg): arg is string | number | null =>
        arg === null || typeof arg === `string` || typeof arg === `number`,
    )
    .filter((arg) => String(arg).length > 0 && devMessage.includes(String(arg)))
    .map((arg) => JSON.stringify(arg))
}

// The check: the production outputs match the expected record for this claim.
function expectEveryClassCoded(): void {
  const codes: Record<string, number> = JSON.parse(
    readFileSync(codesPath, `utf8`),
  )
  const uncoded = exportedErrorClasses
    .map(([name]) => name)
    .filter(
      (name) =>
        !(name in codes) &&
        !callerMessageClasses.has(name) &&
        !fullMessageClasses.has(name),
    )
  expect(uncoded).toEqual([])
}

// The check: the production outputs match the expected record for this claim.
function expectFullTextInProduction(): void {
  for (const name of fullMessageClasses)
    errorSampleArguments[name]!.forEach((args, index) => {
      expect(construct(name, args, `production`).message, name).toBe(
        devMessages[name]![index],
      )
    })
}

// The check: the production outputs match the expected record for this claim.
function expectDevelopmentMessages(): void {
  for (const [name, argSets] of Object.entries(errorSampleArguments))
    argSets.forEach((args, index) => {
      expect(
        construct(name, args, `development`).message,
        `${name} sample ${index}`,
      ).toBe(devMessages[name]![index])
    })
}

// The check: the production outputs match the expected record for this claim.
function expectClassShapeInBothModes(): void {
  for (const [name, argSets] of Object.entries(errorSampleArguments))
    for (const args of argSets) {
      const dev = construct(name, args, `development`)
      const prod = construct(name, args, `production`)
      expect(shape(prod), name).toEqual(shape(dev))
      expect(prod, name).toBeInstanceOf(
        (Errors as unknown as Record<string, ErrorConstructor>)[name]!,
      )
    }
}

// The check: the production outputs match the expected record for this claim.
function expectCodedProductionLines(): void {
  const codes: Record<string, number> = JSON.parse(
    readFileSync(codesPath, `utf8`),
  )
  const seen = new Map<number, string>()
  for (const [name, argSets] of Object.entries(errorSampleArguments)) {
    if (!(name in codes)) continue
    argSets.forEach((args, index) => {
      const message = construct(name, args, `production`).message
      const match = productionLine.exec(message)
      expect(match, `${name}: ${message}`).not.toBeNull()
      const code = Number(match![1])
      expect(Number(match![3]), `${name} anchor`).toBe(code)
      expect(code, `${name} code`).toBe(codes[name])
      for (const input of shownInputs(args, devMessages[name]![index]!))
        expect(match![2] ?? ``, `${name} keeps ${input}`).toContain(input)
    })
    const owner = seen.get(codes[name]!)
    expect(owner, `code ${codes[name]} reused by ${name}`).toBeUndefined()
    seen.set(codes[name]!, name)
  }
  expect(seen.size).toBeGreaterThan(80)
}

// The check: the production outputs match the expected record for this claim.
function expectHostileInputsCoded(): void {
  const codes: Record<string, number> = JSON.parse(
    readFileSync(codesPath, `utf8`),
  )
  for (const [name, argSets] of Object.entries(errorSampleArguments)) {
    if (!(name in codes)) continue
    for (const args of argSets)
      args.forEach((_, position) => {
        for (const hostile of hostileInputs) {
          const replaced = args.map((arg, index) =>
            index === position ? hostile : arg,
          )
          let message: string
          try {
            message = construct(name, replaced, `production`).message
          } catch (error) {
            throw new Error(`${name} argument ${position} threw: ${error}`)
          }
          const match = productionLine.exec(message)
          expect(match, `${name}: ${message}`).not.toBeNull()
          expect(Number(match![1]), name).toBe(codes[name])
          // A plain object never reaches the line, not even inside an array.
          expect(message, name).not.toContain(`secret`)
        }
      })
  }
}

// JSON cannot show these values faithfully, but production logs need them:
// a symbol or bigint shows as a quoted string, and `undefined`, `NaN`, and
// the infinities show as themselves rather than as `null` or nothing.
// The check: the production outputs match the expected record for this claim.
function expectUnencodableValuesShown(): void {
  const codes: Record<string, number> = JSON.parse(
    readFileSync(codesPath, `utf8`),
  )
  for (const [name, argSets] of Object.entries(errorSampleArguments)) {
    if (!(name in codes)) continue
    argSets.forEach((args, index) => {
      args.forEach((arg, position) => {
        if (typeof arg !== `string` || arg.length < 3) return
        if (!devMessages[name]![index]!.includes(arg)) return
        for (const [value, shown] of [
          [Symbol(`probe`), `"Symbol(probe)"`],
          [7n, `"7"`],
          [undefined, `=undefined`],
          [NaN, `=NaN`],
          [-Infinity, `=-Infinity`],
          [[7n, undefined, NaN], `=["7","undefined","NaN"]`],
        ] as const) {
          const replaced = args.map((original, at) =>
            at === position ? value : original,
          )
          const message = construct(name, replaced, `production`).message
          expect(message, `${name} argument ${position}`).toContain(shown)
        }
      })
    })
  }
}

// This receiving driver copies the actual CLI and full frozen catalog into a
// disposable repository, then judges its real stdout. Even a broken stdout
// mode cannot write the active checkout's generated page.
function renderErrorDocs(): string {
  return withErrorDocsFixture((fixture) => {
    const result = fixture.run(`--stdout`)
    if (result.error) throw result.error
    if (result.status !== 0)
      throw new Error(
        `Error docs CLI failed (${result.status}):\n${result.stderr}`,
      )
    return result.stdout
  })
}

// What this oracle owns: the gap report judges the error classes and the
// message builder that produce each error's development and production text,
// by this file's tests. The error sites that throw library text outside
// errors.ts are read from source by error-sites-oracle.ts.
const errorMessagesLaw = {
  statement: `Each exported error class keeps its frozen development message, class shape and fields in both modes, and writes one coded production line that shows its inputs; each library error site keeps its frozen template and code; the generated docs document every code.`,
  authority: `The maintainer decisions of 2026-10-07 and 2026-10-08 stated above, with the frozen fixtures as the model.`,
  limits: `The sample inputs per class and the fixed hostile inputs substituted one argument at a time; error sites are read from source; the docs check covers the actual generator's stdout.`,
}

// The real generator's stdout must document every code with its class.
function documentEveryCode(): void {
  const states = [`cli-stdout-received`, `catalog-compared`] as const
  const reached = new Set<(typeof states)[number]>()
  try {
    const docs = renderErrorDocs()
    reached.add(`cli-stdout-received`)
    expectCodesDocumented(docs)
    reached.add(`catalog-compared`)
    for (const state of states)
      expect(reached.has(state), `${state} history minimum`).toBe(true)
  } finally {
    if (process.env.TANSTACK_DB_ORACLE_STATISTICS === `1`)
      console.info(
        `production-errors.generated-docs reach`,
        Object.fromEntries(
          states.map((state) => [state, Number(reached.has(state))]),
        ),
      )
  }
}

describe(`production error messages`, () => {
  afterEach(() => vi.unstubAllEnvs())

  // Each history names one claim, and its existing check runs the production
  // constructors against the frozen fixtures.
  const classChecks: ReadonlyArray<readonly [string, () => void]> = [
    [
      `codes every exported class except the caller-message bases`,
      expectEveryClassCoded,
    ],
    [
      `keeps the full message in production for full-text classes`,
      expectFullTextInProduction,
    ],
    [`keeps every development message unchanged`, expectDevelopmentMessages],
    [
      `keeps class, name, instanceof, and fields in both modes`,
      expectClassShapeInBothModes,
    ],
    [
      `writes a coded production line with the shown inputs`,
      expectCodedProductionLines,
    ],
    [`writes one coded line for hostile inputs`, expectHostileInputsCoded],
    [
      `shows values that JSON cannot encode in a shown position`,
      expectUnencodableValuesShown,
    ],
  ]
  oracleProperty({
    id: `production-errors.classes`,
    law: errorMessagesLaw,
    owns: [`src/errors.ts`, `src/error-message.ts`],
    histories: classChecks.map(([name]) => name),
    label: (name) => name,
    resolve: (name) => ({
      check: classChecks.find(([candidate]) => candidate === name)![1],
    }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`production-errors.classes`, plan, observe, () =>
        plan.check(),
      ),
    check: forwardAssertionJudgment,
  })

  describe(`error sites`, () => {
    const sites = findErrorSites(
      resolve(testsDirectory, `../src`),
      callerMessageClasses,
    )
    const frozen: Record<
      string,
      {
        file: string
        template: string
        literals: Array<string>
        kind?: `warning`
      }
    > = JSON.parse(readFileSync(sitesPath, `utf8`))

    // Only validateCollectionConfig reaches these diagnostics, and
    // createCollection calls it behind the erasable guard, so production
    // bundles drop the whole module. The bundle check proves that erasure.
    const developmentOnlyFiles = new Set([`collection/config-errors.ts`])

    // Mark only the authored matcher cuts. Source reads, JSON parsing and
    // type analysis stay outside, so their failures keep the driver path.
    function expectEverySiteCoded(): void {
      oracleAssertion(`source sites: coded library text`, () =>
        expect(
          sites.plain.filter(({ file }) => !developmentOnlyFiles.has(file)),
        ).toEqual([]),
      )
    }

    function expectSiteMessagesFrozen(): void {
      const current = Object.fromEntries(
        sites.coded.map(({ code, file, template, literals, kind }) => [
          code,
          {
            file,
            template,
            literals: literals.filter((text) => /[A-Za-z]/.test(text)),
            ...(kind === `warning` ? { kind } : {}),
          },
        ]),
      )
      oracleAssertion(`source sites: unique site codes`, () =>
        expect(sites.coded).toHaveLength(Object.keys(current).length),
      )
      oracleAssertion(`source sites: frozen messages and codes`, () =>
        expect(current).toEqual(frozen),
      )
    }

    function expectShowableValuesPassed(): void {
      for (const site of sites.coded)
        for (const interpolation of site.interpolations.filter(
          ({ showable }) => showable,
        ))
          oracleAssertion(`source sites: shown interpolation values`, () =>
            expect(
              // A value covers an interpolation that contains it, such as
              // `key` in `String(key)`, or one it contains, such as
              // `syncFailure` in `syncFailure !== undefined`.
              site.values.some(
                ({ expression, parts }) =>
                  interpolation.parts.includes(expression) ||
                  parts.includes(interpolation.expression),
              ),
              `${site.file} error ${site.code} drops \${${interpolation.expression}}`,
            ).toBe(true),
          )
    }

    // Production lines never carry plain objects, such as rows.
    function expectOnlyShowableValues(): void {
      const hidden = sites.coded.flatMap(({ file, code, values }) =>
        values
          .filter(({ showable }) => !showable)
          .map(({ expression }) => `${file} error ${code}: ${expression}`),
      )
      oracleAssertion(`source sites: showable code values`, () =>
        expect(hidden).toEqual([]),
      )
    }

    function expectClassGuardCodes(): void {
      const codes: Record<string, number> = JSON.parse(
        readFileSync(codesPath, `utf8`),
      )
      for (const guard of sites.classGuards)
        oracleAssertion(`source sites: class guard codes`, () =>
          expect(guard.code, `${guard.file} ${guard.name}`).toBe(
            codes[guard.name],
          ),
        )
    }

    // Developer hints are development-only (maintainer decision,
    // 2026-10-08). Their text is frozen here, and the bundle check proves a
    // production bundle drops every frozen literal.
    function expectDevelopmentOnlyLiteralsFrozen(): void {
      const frozenRegions: Array<{ file: string; literals: Array<string> }> =
        JSON.parse(readFileSync(developmentOnlyPath, `utf8`))
      oracleAssertion(`source sites: frozen developer hints`, () =>
        expect(sites.developmentOnly).toEqual(frozenRegions),
      )
    }

    // The warning and sink laws read where a message is used, so a coded
    // message is used where it is written, not stored first.
    function expectCodedMessagesUsedInPlace(): void {
      oracleAssertion(`source sites: coded messages are used in place`, () =>
        expect(
          sites.coded
            .filter(({ stored }) => stored)
            .map(({ file, code }) => `${file} ${code}`),
        ).toEqual([]),
      )
    }

    // A warning says so (maintainer decision, 2026-10-08): a console.warn
    // message uses codedWarning, and nothing else does.
    function expectWarningsCoded(): void {
      const mismatched = sites.coded
        .filter(({ kind, inWarn }) => (kind === `warning`) !== inWarn)
        .map(({ file, code, kind }) => `${file} ${kind} ${code}`)
      oracleAssertion(`source sites: warning message kind`, () =>
        expect(mismatched).toEqual([]),
      )
      const warning = codedWarning(7, { key: 1 })
      oracleAssertion(`source sites: documented warning line`, () =>
        expect(warning).toBe(
          `TanStack DB warning 7 (key=1): ${docsUrl}#warning-7`,
        ),
      )
    }

    function expectNoClassCodeReuse(): void {
      const codes: Record<string, number> = JSON.parse(
        readFileSync(codesPath, `utf8`),
      )
      const classCodes = new Set(Object.values(codes))
      oracleAssertion(`source sites: separate class and site codes`, () =>
        expect(sites.coded.filter(({ code }) => classCodes.has(code))).toEqual(
          [],
        ),
      )
    }

    const siteChecks: ReadonlyArray<readonly [string, () => void]> = [
      [`codes every site that throws library text`, expectEverySiteCoded],
      [
        `keeps each site's development message and code`,
        expectSiteMessagesFrozen,
      ],
      [
        `passes every showable interpolated value to the code line`,
        expectShowableValuesPassed,
      ],
      [
        `passes only values that the code line can show`,
        expectOnlyShowableValues,
      ],
      [
        `registers the code of every error class outside errors.ts`,
        expectClassGuardCodes,
      ],
      [
        `freezes every development-only literal`,
        expectDevelopmentOnlyLiteralsFrozen,
      ],
      [
        `uses every coded message where it is written`,
        expectCodedMessagesUsedInPlace,
      ],
      [`codes a console.warn message as a warning`, expectWarningsCoded],
      [`never reuses a class code`, expectNoClassCodeReuse],
    ]
    oracleProperty({
      id: `production-errors.sites`,
      law: errorMessagesLaw,
      // The census reads these messages at their source sites. Window and
      // initial-load failures keep their diagnostic contract independently
      // of the runtime oracles that judge error identity and publication.
      owns: [
        `src/errors.ts`,
        `src/error-message.ts`,
        `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow`,
        `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.recordSubsetError`,
      ],
      histories: siteChecks.map(([name]) => name),
      label: (name) => name,
      resolve: (name) => ({
        check: siteChecks.find(([candidate]) => candidate === name)![1],
      }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(`production-errors.sites`, plan, observe, () =>
          plan.check(),
        ),
      check: forwardAssertionJudgment,
    })
  })

  // The frozen site catalog supplies the development text. The same runtime
  // console boundary receives the documented code line in production.
  const effectConsoleSites: Record<string, { template: string }> = JSON.parse(
    readFileSync(sitesPath, `utf8`),
  )
  const effectConsoleHistories = (
    [`development`, `production`] as const
  ).flatMap((mode) =>
    ([`batch`, `entry`] as const).flatMap((handler) =>
      [false, true].flatMap((asynchronous) =>
        [false, true].map((onErrorThrows) => ({
          mode,
          handler,
          asynchronous,
          onErrorThrows,
        })),
      ),
    ),
  )
  oracleProperty({
    id: `production-errors.effect-console`,
    law: {
      statement: `An Effect handler failure that reaches console.error reports its original Error with the diagnostic text for the current build mode.`,
      authority: `Live Queries, Error handling, and docs/errors.md, codes 224 through 226. The production message format is owned by the error message contract.`,
      limits: `One matching row delivered to an Effect batch or entry handler, with no onError or one that throws synchronously.`,
    },
    owns: [`src/query/effect.ts#reportError`, `src/error-message.ts`],
    histories: effectConsoleHistories,
    label: ({ mode, handler, asynchronous, onErrorThrows }) =>
      `${mode} ${asynchronous ? `asynchronous` : `synchronous`} ${handler} failure ${onErrorThrows ? `with an onError failure` : `without onError`}`,
    model: ({ mode, onErrorThrows }) => {
      const message = (code: number) =>
        mode === `development`
          ? effectConsoleSites[code]!.template
          : `TanStack DB error ${code}: ${docsUrl}#error-${code}`
      return onErrorThrows
        ? [
            [message(224), `onError failure`],
            [message(225), `handler failure`],
          ]
        : [[message(226), `handler failure`]]
    },
    driver: async (history, observe) => {
      const original = new Error(`handler failed`)
      const secondary = new Error(`onError failed`)
      const fail = () => {
        if (history.asynchronous) return Promise.reject(original)
        throw original
      }
      const rows = Errors.createCollection(
        Errors.localOnlyCollectionOptions({
          getKey: (row: { id: number }) => row.id,
          initialData: [{ id: 1 }],
        }),
      )
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      vi.stubEnv(`NODE_ENV`, history.mode)
      let effect: ReturnType<typeof Errors.createEffect> | undefined
      try {
        effect = Errors.createEffect({
          query: (q) => q.from({ row: rows }),
          ...(history.handler === `batch`
            ? { onBatch: fail }
            : { onEnter: fail }),
          ...(history.onErrorThrows
            ? {
                onError: () => {
                  throw secondary
                },
              }
            : {}),
        })
        await flushPromises()
        observe(
          `console diagnostics`,
          consoleError.mock.calls.map(([message, error]) => [
            message,
            error === original
              ? `handler failure`
              : error === secondary
                ? `onError failure`
                : error,
          ]),
        )
      } finally {
        await effect?.dispose()
        await rows.cleanup()
        consoleError.mockRestore()
        vi.unstubAllEnvs()
      }
    },
    check: (_history, observations, expected) => {
      const actual = observations.find(
        ({ checkpoint }) => checkpoint === `console diagnostics`,
      )?.value
      return isDeepStrictEqual(actual, expected)
        ? { kind: `pass` }
        : violation(
            `console diagnostics`,
            `Effect logged a different diagnostic`,
            undefined,
            { actual, expected },
          )
    },
  })

  /**
   * The frozen site law also owns the message that an actual failed initial
   * ordered load writes. The source census cannot see a runtime-only mutation.
   * Reuse the initial-load receiver/model for its native path and Error identity;
   * this property adds only the declared build mode and console observation.
   * The four required constructions enter each mode/outcome at least five times
   * per complete campaign. Reach uses the held request and native settlement,
   * never whether the diagnostic is correct. The completed-record callback
   * snapshots initial diagnostics before native cleanup; the complete raw calls
   * and cleanup diagnostics stay in the trace. Both outer restorations run even
   * when one fails, without turning an apparatus fault into expected text.
   */
  type InitialDiagnosticHistory = InitialLoadHistory & {
    mode: `development` | `production`
    // Generator bookkeeping: the production state this construction must enter.
    requiredState: string | null
  }
  type ConsoleArgument = {
    type: string
    value?: string | number | boolean | null
  }
  type InitialDiagnosticTrace = {
    mode: string | undefined
    load: InitialLoadTrace
    // Full raw session calls retain native cleanup diagnostics as apparatus data.
    calls: Array<Array<ConsoleArgument>>
    // Only this snapshot belongs to the completed initial diagnostic phase.
    diagnosticCalls: Array<Array<ConsoleArgument>>
  }

  // Preserve raw primitive values and argument arity/type. Original Error
  // identity is observed through preload/health, not console serialization.
  function captureConsoleCalls(
    calls: ReadonlyArray<ReadonlyArray<unknown>>,
  ): Array<Array<ConsoleArgument>> {
    return calls.map((args) =>
      args.map((value): ConsoleArgument => ({
        type: typeof value,
        ...(value === null ||
        [`string`, `number`, `boolean`].includes(typeof value)
          ? { value: value as string | number | boolean | null }
          : {}),
      })),
    )
  }
  const diagnosticCells = [
    {
      mode: `development`,
      outcome: `reject`,
      state: `development initial rejection`,
    },
    {
      mode: `development`,
      outcome: `fulfill`,
      state: `development initial fulfillment`,
    },
    {
      mode: `production`,
      outcome: `reject`,
      state: `production initial rejection`,
    },
    {
      mode: `production`,
      outcome: `fulfill`,
      state: `production initial fulfillment`,
    },
  ] as const
  const diagnosticValues = {
    width: fc.integer({ min: 1, max: 2 }),
    firstId: fc.integer({ min: -3, max: 3 }),
    extraRows: fc.integer({ min: 0, max: 3 }),
    message: fc.oneof(
      fc.string({ maxLength: 64 }),
      fc.constantFrom(
        ``,
        `quote" and \\`,
        `line\nbreak`,
        `line\u2028break\u2029`,
      ),
    ),
    construction: fc.constant(`random` as const),
  }
  // Constructed named-state histories must be members of the arbitrary too.
  const diagnosticHistories: fc.Arbitrary<InitialDiagnosticHistory> = fc.oneof(
    fc.record({
      ...diagnosticValues,
      mode: fc.constantFrom(`development` as const, `production` as const),
      outcome: fc.constantFrom(`reject` as const, `fulfill` as const),
      requiredState: fc.constant(null),
    }),
    ...diagnosticCells.map((cell) =>
      fc.record({
        ...diagnosticValues,
        mode: fc.constant(cell.mode),
        outcome: fc.constant(cell.outcome),
        requiredState: fc.constant(cell.state),
      }),
    ),
  )
  const diagnosticConstructions = diagnosticCells.map((cell) => ({
    name: cell.state,
    enters: [cell.state],
    build: (history: InitialDiagnosticHistory): InitialDiagnosticHistory => ({
      ...history,
      mode: cell.mode,
      outcome: cell.outcome,
      requiredState: cell.state,
    }),
  }))

  // The catalog, not current source or console output, supplies the full body.
  // The public production format shows a primitive string as one-line JSON.
  function initialDiagnosticMessage(history: InitialDiagnosticHistory): string {
    if (history.mode === `development`)
      return effectConsoleSites[229]!.template.replace(
        '${normalized.message}',
        () => history.message,
      )
    const cause = JSON.stringify(history.message)
      .replaceAll(`\u2028`, `\\u2028`)
      .replaceAll(`\u2029`, `\\u2029`)
    return `TanStack DB error 229 (cause=${cause}): ${docsUrl}#error-229`
  }

  function enteredDiagnosticState(
    history: InitialDiagnosticHistory,
    trace: InitialDiagnosticTrace,
  ): string | undefined {
    const held = trace.load.held
    const active = held.loads.filter((load) => !load.aborted)
    const request = active[0]
    if (
      trace.mode !== history.mode ||
      held.status !== `loading` ||
      held.preload.kind !== `pending` ||
      held.sourceStatus !== `ready` ||
      held.sourceHealth.error !== null ||
      held.sourceHealth.failureReason !== null ||
      active.length !== 1 ||
      !request?.ordered ||
      request.limit !== history.width ||
      request.outcome !== `pending`
    )
      return undefined
    const settled = trace.load.settled.loads.find(
      (load) => load.serial === request.serial,
    )
    const outcome = history.outcome === `reject` ? `rejected` : `fulfilled`
    if (settled?.outcome !== outcome) return undefined
    if (
      history.outcome === `reject` &&
      !trace.load.settled.fatalEntries.some(
        (entry) => entry.fatal && entry.status === `loading`,
      )
    )
      return undefined
    return diagnosticCells.find(
      (cell) => cell.mode === history.mode && cell.outcome === history.outcome,
    )!.state
  }

  function checkInitialDiagnostic(
    history: InitialDiagnosticHistory,
    observations: ReadonlyArray<Observation>,
    expected: string,
  ): Verdict {
    const trace = observations.find(
      (entry) => entry.checkpoint === `initial diagnostic trace`,
    )?.value as InitialDiagnosticTrace | undefined
    if (!trace)
      return violation(
        `initial diagnostic trace`,
        `missing native receiving trace`,
        `initial diagnostic observation`,
      )
    // Existing public settlement/health checks retain the original Error token.
    // A same-message replacement Error therefore cannot pass on text alone.
    for (const snapshot of [trace.load.settled, trace.load.later]) {
      const result = checkInitialLoadSnapshot(
        snapshot,
        modelInitialLoad(history),
        `initial diagnostic settlement`,
      )
      if (result.kind === `violation`) return result
    }
    if (
      history.requiredState !== null &&
      !observations.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === history.requiredState,
      )
    )
      return violation(
        `reach`,
        `the construction did not enter ${history.requiredState}`,
        `initial diagnostic reach`,
      )
    if (enteredDiagnosticState(history, trace) === undefined)
      return violation(
        `initial diagnostic trace`,
        `the native initial-load premise was not reached`,
        `initial diagnostic reach`,
      )
    if (history.outcome === `fulfill`) {
      if (trace.diagnosticCalls.length !== 0)
        return violation(
          `initial diagnostic console`,
          `a successful initial load wrote an error diagnostic`,
          `initial subset diagnostic text`,
        )
    } else {
      if (trace.diagnosticCalls.length === 0)
        return violation(
          `initial diagnostic console`,
          `the initial failure diagnostic is missing`,
          `initial subset diagnostic text`,
        )
      for (const call of trace.diagnosticCalls) {
        const first = call[0]
        const raw = first?.type === `string` ? first.value : undefined
        // The existing dev-only decoration is not a new exact-prefix law.
        // Keep the complete raw argument in the trace; compare the frozen body.
        const body =
          typeof raw === `string` && history.mode === `development`
            ? raw.replace(/^\[Live Query Error\] /, ``)
            : raw
        if (body !== expected)
          return violation(
            `initial diagnostic console`,
            `the initial failure diagnostic changed`,
            `initial subset diagnostic text`,
            { actual: call, expected },
          )
      }
    }
    if (trace.load.cleanupErrors?.length)
      return violation(
        `initial diagnostic cleanup`,
        `native initial-load cleanup failed`,
        `initial diagnostic cleanup`,
        { actual: trace.load.cleanupErrors, expected: [] },
      )
    return { kind: `pass` }
  }

  function corruptInitialDiagnostic(
    observations: ReadonlyArray<Observation>,
    corrupt: (trace: InitialDiagnosticTrace) => InitialDiagnosticTrace,
  ): ReadonlyArray<Observation> {
    return observations.map((entry) =>
      entry.checkpoint === `initial diagnostic trace`
        ? { ...entry, value: corrupt(entry.value as InitialDiagnosticTrace) }
        : entry,
    )
  }

  oracleProperty({
    id: `production-errors.initial-subset-console`,
    law: {
      statement: `A real initial ordered subset failure writes its frozen development body or coded production line while preserving the original Error in preload and health.`,
      authority: `The existing 2026-10-07/08 error-message decisions, frozen site229 and docs/errors.md; ARCHITECTURE laws10/16/17 supply the initial-load and original-cause neighbors.`,
      limits: `One current held ordered load on a ready healthy source, primitive messages, widths1/2, Node development/production modes. No process-absent browser, build erasure, after-ready request, replay, abort, exact dev-prefix or global log-volume promise.`,
    },
    owns: [
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.recordSubsetError`,
    ],
    histories: {
      arbitrary: diagnosticHistories,
      runs: 24,
      fixedSeeds: [20261203],
      states: diagnosticCells.map((cell) => cell.state),
      constructed: diagnosticConstructions,
      bases: 5,
    },
    model: initialDiagnosticMessage,
    driver: async (history, observe) => {
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      await withOracleCleanup(async () => {
        vi.stubEnv(`NODE_ENV`, history.mode)
        const mode = process.env.NODE_ENV
        const phases: Array<InitialDiagnosticTrace[`diagnosticCalls`]> = []
        const load = await receiveInitialLoad(history, {
          probeFatalEntry: true,
          // The existing receiver marks completed recording before native
          // cleanup. This callback records only; the check still owns text.
          onRecorded: () => {
            const calls = captureConsoleCalls(consoleError.mock.calls)
            phases.push(calls)
            observe(`initial diagnostic console`, calls)
          },
        })
        if (phases.length !== 1)
          throw new Error(`Expected exactly one initial diagnostic phase cut`)
        const trace: InitialDiagnosticTrace = {
          mode,
          load,
          calls: captureConsoleCalls(consoleError.mock.calls),
          diagnosticCalls: phases[0]!,
        }
        observe(`initial diagnostic trace`, trace)
        const state = enteredDiagnosticState(history, trace)
        if (state !== undefined) observe(`reach`, state)
        if (load.cleanupErrors?.length)
          observe(`initial diagnostic cleanup`, load.cleanupErrors)
      }, [() => consoleError.mockRestore(), () => vi.unstubAllEnvs()])
    },
    check: checkInitialDiagnostic,
    calibrations: [
      ...diagnosticConstructions.map((construction) => ({
        name: `requires ${construction.name}`,
        history: { constructed: construction.name },
        law: `initial diagnostic reach`,
        difference: `the construction did not enter ${construction.name}`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            (entry) =>
              !(
                entry.checkpoint === `reach` &&
                entry.value === construction.name
              ),
          ),
      })),
      ...(
        [
          [`development`, `development initial rejection`],
          [`production`, `production initial rejection`],
        ] as const
      ).map(([mode, construction]) => ({
        name: `rejects the other mode's initial diagnostic in ${mode}`,
        history: { constructed: construction },
        law: `initial subset diagnostic text`,
        corrupt: (
          observations: ReadonlyArray<Observation>,
          history: InitialDiagnosticHistory,
        ) =>
          corruptInitialDiagnostic(observations, (trace) => ({
            ...trace,
            diagnosticCalls: [
              [
                {
                  type: `string`,
                  value: initialDiagnosticMessage({
                    ...history,
                    mode: mode === `development` ? `production` : `development`,
                  }),
                },
              ],
            ],
          })),
      })),
      {
        name: `rejects a missing initial failure diagnostic`,
        history: { constructed: `development initial rejection` },
        law: `initial subset diagnostic text`,
        corrupt: (observations) =>
          corruptInitialDiagnostic(observations, (trace) => ({
            ...trace,
            diagnosticCalls: [],
          })),
      },
      {
        name: `rejects a changed production cause`,
        history: { constructed: `production initial rejection` },
        law: `initial subset diagnostic text`,
        corrupt: (observations, history) =>
          corruptInitialDiagnostic(observations, (trace) => ({
            ...trace,
            diagnosticCalls: [
              [
                {
                  type: `string`,
                  value: initialDiagnosticMessage({
                    ...history,
                    message: `${history.message} changed`,
                  }),
                },
              ],
            ],
          })),
      },
      {
        name: `rejects a same-message replacement Error`,
        history: { constructed: `development initial rejection` },
        law: `initial preload`,
        corrupt: (observations) =>
          corruptInitialDiagnostic(observations, (trace) => ({
            ...trace,
            load: {
              ...trace.load,
              settled: {
                ...trace.load.settled,
                preload: { kind: `rejected`, cause: `unknown` },
              },
            },
          })),
      },
      {
        name: `keeps a diagnostic mismatch primary with cleanup diagnostics`,
        history: { constructed: `development initial rejection` },
        law: `initial subset diagnostic text`,
        difference: `the initial failure diagnostic changed`,
        corrupt: (observations, history) =>
          corruptInitialDiagnostic(observations, (trace) => ({
            ...trace,
            diagnosticCalls: [
              [
                {
                  type: `string`,
                  value: `${initialDiagnosticMessage(history)} changed`,
                },
              ],
            ],
            load: {
              ...trace.load,
              cleanupErrors: [`secondary cleanup failure`],
            },
          })),
      },
    ],
    timeout: 120_000,
  })

  oracleProperty({
    id: `production-errors.generated-docs`,
    law: errorMessagesLaw,
    owns: [`src/errors.ts`, `src/error-message.ts`],
    histories: [`documents every code with its class`],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `production-errors.generated-docs`,
        plan,
        observe,
        documentEveryCode,
      ),
    check: forwardAssertionJudgment,
  })
})
