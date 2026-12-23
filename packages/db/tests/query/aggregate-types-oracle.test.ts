/**
 * This oracle owns the TypeScript result types of the aggregate builders,
 * checked by the compiler on the aggregate and on the field a grouped select
 * publishes. It owns `count`, `sum`, `avg`, `min` and `max` in
 * `src/query/builder/functions.ts`.
 *
 * ```ts
 * count(row.label)                 // → Aggregate<number>, whatever the field's nullability
 * sum(row.amount)                  // → Aggregate<number>, when amount: number
 * sum(row.maybeAmount)             // → Aggregate<number | undefined>, when maybeAmount?: number | null
 * min(row.label)                   // → Aggregate<string | undefined>, when label: string | null
 * sum(detail.amount)               // → Aggregate<number | undefined>, when detail is the optional side of a leftJoin
 * sum(value)                       // → a compile error, when value: T extends a type that may lie outside the domain
 * ```
 *
 * The result type of an aggregate says what a grouped live query can publish
 * for it. A group whose values are all null or undefined publishes
 * `undefined` for `sum`, `avg`, `min` and `max` (the aggregate-values
 * oracle's null-group law), so their types admit `undefined` exactly when
 * the argument's type admits null or undefined. `count` always publishes a
 * number.
 *
 * Law (aggregate result type): for every aggregate call over a supported
 * argument, in a grouped select or on the optional side of a left join, the
 * aggregate's type and the published field's type are: `number` for `count`;
 * `number` for `sum` and `avg`; the argument's non-null type for `min` and
 * `max`; and, for all but `count`, with `| undefined` exactly when the
 * argument's type admits null or undefined.
 *
 * Authority: decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21:
 * aggregates over nullable arguments widen to `T | undefined`, and
 * non-nullable arguments keep `number` and `T`; a group with no other value
 * publishes `undefined`.
 *
 * The cases are a finite cross of aggregate, value domain, field nullability
 * and source. Each case resolves to a generated consumer program; the driver
 * is the real TypeScript compiler over the package's source entry, which
 * records every diagnostic. The model writes the expected type from the case
 * alone, and the program asserts type equality, so any diagnostic in the
 * consumer is a mismatch.
 *
 * Limits: refs to collection fields, and a generic helper over
 * `RefLeaf<field type>`; no literals or wrapped expressions. A forwarded
 * `RefLeaf<T | undefined>` is the type `RefLeaf<T>`, so it cannot carry
 * undefined and is not generated; a helper constrained to a nullable ref
 * union (`RefLeaf<T> | null`) does not compile, before this change as after.
 * `count` over any domain is checked only for numbers and strings; built
 * declarations are a separate receiver.
 */
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { oracleProperty, pass, violation } from '../oracle-property.js'
import type { Observation } from '../oracle-property.js'

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const domainsOf = {
  count: [`number`, `string`],
  sum: [`number`],
  avg: [`number`],
  min: [`number`, `string`, `Date`, `bigint`],
  max: [`number`, `string`, `Date`, `bigint`],
} as const
type Fn = keyof typeof domainsOf
// How the row type declares the field.
const fields = [`plain`, `null`, `optional`, `optional null`] as const
type Field = (typeof fields)[number]
// Where the argument comes from: a grouped select, the optional side of a
// left join, or a generic helper that forwards a ref of the field's type.
const sources = [`grouped`, `left join`, `forwarder`] as const

type ResultCase = {
  kind: `result`
  fn: Fn
  domain: string
  field: Field
  source: (typeof sources)[number]
}
// An aggregate with a value domain rejects an argument whose type may lie
// outside it, as a helper constrained only to any expression does.
type AdmissionCase = { kind: `admission`; fn: Exclude<Fn, `count`> }
type Case = ResultCase | AdmissionCase

const cases: Array<Case> = [
  ...(Object.keys(domainsOf) as Array<Fn>).flatMap((fn) =>
    domainsOf[fn].flatMap((domain) =>
      fields.flatMap((field) =>
        sources
          // `RefLeaf<T | undefined>` is the type `RefLeaf<T>`: its value sits in
          // an optional property, so a forwarded ref cannot carry undefined.
          .filter((source) => source !== `forwarder` || field !== `optional`)
          .map((source): ResultCase => ({
            kind: `result`,
            fn,
            domain,
            field,
            source,
          })),
      ),
    ),
  ),
  ...([`sum`, `avg`, `min`, `max`] as const).map((fn): AdmissionCase => ({
    kind: `admission`,
    fn,
  })),
]
const labelOf = (item: Case): string =>
  item.kind === `admission`
    ? `${item.fn} rejects a broad forwarder`
    : `${item.fn} ${item.domain} ${item.field} ${item.source}`

const fieldType = ({ domain, field }: ResultCase): string =>
  ({
    plain: domain,
    null: `${domain} | null`,
    optional: `${domain} | undefined`,
    'optional null': `${domain} | null | undefined`,
  })[field]
const declaration = (item: ResultCase): string =>
  item.field.startsWith(`optional`)
    ? `value?: ${fieldType({ ...item, field: item.field === `optional` ? `plain` : `null` })}`
    : `value: ${fieldType(item)}`

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

// The argument admits null or undefined when its field does, or when it is
// read from the optional side of a left join.
function expectedType({ fn, domain, field, source }: ResultCase): string {
  if (fn === `count`) return `number`
  const value = fn === `sum` || fn === `avg` ? `number` : domain
  return field !== `plain` || source === `left join`
    ? `${value} | undefined`
    : value
}

type Plan = { label: string; source: string; expected: string }

const prelude = `import type { Collection } from '@tanstack/db'
import type { Aggregate, BasicExpression } from '../../src/query/ir.js'
import type { RefProxy } from '../../src/query/builder/ref-proxy.js'
import type { RefLeaf } from '../../src/query/builder/types.js'

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false
`

function consumer(item: Case): Plan {
  if (item.kind === `admission`)
    return {
      label: labelOf(item),
      expected: `a rejected call`,
      source: `import { ${item.fn} } from '@tanstack/db'
${prelude}
type Broad =
  | Aggregate
  | BasicExpression
  | RefProxy<any>
  | RefLeaf<any>
  | string
  | number
  | boolean
  | bigint
  | Date
  | null
  | undefined
  | Array<unknown>
export const forward = <T extends Broad>(value: T) => {
  // @ts-expect-error a broad expression may lie outside the domain
  ${item.fn}(value)
}
`,
    }
  const expected = expectedType(item)
  const argument =
    item.source === `forwarder`
      ? `forward(ref)`
      : `${item.source === `grouped` ? `row` : `joined`}.value`
  const select = `({ ${item.source === `left join` ? `row: joined` : `row`} }) => {
      const forward = <T extends RefLeaf<${fieldType(item)}>>(value: T) =>
        ${item.fn}(value)
      const aggregate = ${item.source === `forwarder` ? argument : `${item.fn}(${argument})`}
      const aggregateType: Equal<typeof aggregate, Aggregate<${expected}>> = true
      return { result: aggregate, forward }
    }`
  const query =
    item.source === `left join`
      ? `q
          .from({ group: groups })
          .leftJoin({ row: rows }, ({ group, row }) => eq(group.id, row.g))
          .groupBy(({ group }) => group.id)
          .select(${select})`
      : `q.from({ row: rows }).groupBy(({ row }) => row.g).select(${select})`
  return {
    label: labelOf(item),
    expected,
    source: `import { createLiveQueryCollection, eq, ${item.fn} } from '@tanstack/db'
${prelude}
type Row = { id: number; g: string; ${declaration(item)} }
declare const rows: Collection<Row, number>
declare const groups: Collection<{ id: string }, string>
// A ref of the field's own type, as a generic helper receives it.
declare const ref: RefLeaf<${fieldType(item)}>

const live = createLiveQueryCollection((q) => ${query})
type Published = (typeof live.toArray)[number][\`result\`]
const publishedType: Equal<Published, ${expected}> = true
export { live, publishedType }
`,
  }
}

// ---------------------------------------------------------------------------
// Production driver: the TypeScript compiler
// ---------------------------------------------------------------------------

// Only compiler mechanics are cached. Every case gets a fresh consumer AST.
// Public imports resolve to source, so stale built declarations cannot make
// this source contract pass.
const packageRoot = resolve(process.cwd())
const filename = resolve(
  packageRoot,
  `tests/query/__generated-aggregate-types.ts`,
)
const config = ts.readConfigFile(
  resolve(packageRoot, `tsconfig.json`),
  ts.sys.readFile,
)
if (config.error)
  throw new Error(
    ts.flattenDiagnosticMessageText(config.error.messageText, `\n`),
  )
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageRoot)
const options: ts.CompilerOptions = {
  ...parsed.options,
  rootDir: resolve(packageRoot, `../..`),
  noEmit: true,
  noUnusedLocals: false,
  noUnusedParameters: false,
  paths: {
    ...parsed.options.paths,
    '@tanstack/db': [resolve(packageRoot, `src/index.ts`)],
  },
}
const host = ts.createCompilerHost(options)
const originalGetSource = host.getSourceFile.bind(host)
const dependencies = new Map<string, ts.SourceFile>()
let generated = ``
host.getSourceFile = (name, version, onError, fresh) => {
  if (name === filename)
    return ts.createSourceFile(name, generated, version, true)
  let source = dependencies.get(name)
  if (!source) {
    source = originalGetSource(name, version, onError, fresh)
    if (source) dependencies.set(name, source)
  }
  return source
}
let previous: ts.Program | undefined

// The driver compiles the case's consumer and records every diagnostic as
// plain data: its file, line, code and message.
type Diagnostic = {
  file: string
  line: number | undefined
  code: number
  message: string
}

function compileDriver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
) {
  generated = plan.source
  const program = ts.createProgram([filename], options, host, previous)
  previous = program
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
  observe(
    `diagnostics`,
    diagnostics.map((diagnostic): Diagnostic => ({
      file:
        diagnostic.file === undefined
          ? `(no file)`
          : diagnostic.file.fileName === filename
            ? `(generated consumer)`
            : relative(packageRoot, diagnostic.file.fileName),
      line:
        diagnostic.file && diagnostic.start !== undefined
          ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
              .line + 1
          : undefined,
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ` `),
    })),
  )
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------

// The consumer asserts the expected type twice, so the law holds exactly when
// the compiler reports nothing. A diagnostic anywhere else is a setup error,
// which judges nothing about the law.
function checkResultType(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
): ReturnType<typeof violation> | typeof pass {
  const observed = trace.find(({ checkpoint }) => checkpoint === `diagnostics`)
  if (observed === undefined)
    return violation(`diagnostics`, `the compiler was not run`, `result type`)
  const diagnostics = observed.value as Array<Diagnostic>
  const setup = diagnostics.filter(
    ({ file }) => file !== `(generated consumer)`,
  )
  if (setup.length > 0)
    return violation(
      `diagnostics`,
      `the consumer did not compile cleanly: ${setup[0]!.file}: ${setup[0]!.message}`,
      `setup`,
    )
  if (diagnostics.length > 0)
    return violation(
      `diagnostics`,
      `${plan.label} is not ${plan.expected}: ${diagnostics[0]!.message}`,
      `result type`,
      { actual: diagnostics.map(({ message }) => message), expected: [] },
    )
  return pass
}

const corrupt =
  (diagnostic: Diagnostic) => (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `diagnostics`
        ? {
            ...entry,
            value: [...(entry.value as Array<Diagnostic>), diagnostic],
          }
        : entry,
    )

oracleProperty({
  id: `aggregate.result-type`,
  law: {
    statement: `For every aggregate call over a supported argument, in a grouped select or on the optional side of a left join, the aggregate's type and the published field's type are number for count, number for sum and avg, and the argument's non-null type for min and max, each but count with | undefined exactly when the argument's type admits null or undefined.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: aggregates over nullable arguments widen to T | undefined; non-nullable arguments keep number and T; a group with no other value publishes undefined.`,
    limits: `Refs to collection fields and a generic helper over RefLeaf<field type> (never RefLeaf<T | undefined>, which is RefLeaf<T>); count only over numbers and strings; source entries only, not built declarations.`,
  },
  owns: [
    `src/query/builder/functions.ts#count`,
    `src/query/builder/functions.ts#sum`,
    `src/query/builder/functions.ts#avg`,
    `src/query/builder/functions.ts#min`,
    `src/query/builder/functions.ts#max`,
  ],
  histories: cases,
  label: labelOf,
  resolve: consumer,
  model: () => ({}),
  driver: compileDriver,
  check: (plan, trace) => checkResultType(plan, trace),
  calibrations: [
    {
      name: `a widened type mismatch is rejected`,
      law: `result type`,
      corrupt: corrupt({
        file: `(generated consumer)`,
        line: 12,
        code: 2322,
        message: `Type 'false' is not assignable to type 'true'.`,
      }),
    },
    {
      name: `a dependency error is not a pass`,
      law: `setup`,
      corrupt: corrupt({
        file: `src/query/builder/functions.ts`,
        line: 1,
        code: 2304,
        message: `Cannot find name 'Aggregate'.`,
      }),
    },
  ],
})
