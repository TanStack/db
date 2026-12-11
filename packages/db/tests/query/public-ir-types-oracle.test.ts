/**
 * # Does the public `IR.PropRef` surface keep its documented alias types?
 *
 * Authority: the published API reference for `IR.PropRef`
 * (`docs/reference/@tanstack/namespaces/IR/classes/PropRef.md`). Its public
 * constructor is `new PropRef(path, sourceAlias?, bindingId?)` with optional
 * `string` parameters, and the class exposes `readonly sourceAlias?: string`
 * and `readonly bindingId?: string`. Custom collections read these fields from
 * received expressions, so the public domain of each is exactly
 * `string | undefined`. The compiler's selected-result scope overload is
 * `@internal`; it is not part of this surface, and a consumer that reads the
 * constructor's parameters must not see its private symbol.
 *
 * The grammar crosses the two optional fields with four consumer subjects: a
 * constructor call, a write into `ConstructorParameters<typeof IR.PropRef>`,
 * a read of the public property, and a read of that constructor parameter.
 * Writes take ten value forms whose static domains are written here by hand;
 * reads assign the field to five declared targets. The independent model is
 * set inclusion over those domains: a write is admitted exactly when its
 * domain lies inside `string | undefined`, and a read exactly when
 * `string | undefined` lies inside the target. It never imports production
 * types or classifiers.
 *
 * The driver is the real TypeScript compiler. Each history resolves to one
 * generated consumer program that imports only the public `@tanstack/db`
 * entry, with one candidate per line. Diagnostics must fall on exactly the
 * rejected lines, and no other diagnostic may appear, so a missing import or
 * an unrelated compiler failure never counts as rejection. This checks the
 * source entry; built declarations and npm resolution are separate receivers.
 */
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import type { Observation } from '../oracle-config.js'

// ---------------------------------------------------------------------------
// Grammar
// ---------------------------------------------------------------------------

// The two optional public fields and their constructor positions.
const fields = [
  { name: `sourceAlias`, parameter: 1 },
  { name: `bindingId`, parameter: 2 },
] as const
type Field = (typeof fields)[number]

type Atom = `string` | `undefined` | `number` | `null` | `boolean` | `symbol`
const publicDomain: ReadonlyArray<Atom> = [`string`, `undefined`]

// Value forms, each with the static domain that its expression has. `maybe`
// is declared in the consumer as `string | undefined`.
const values: ReadonlyArray<{
  name: string
  expression: string
  domain: ReadonlyArray<Atom>
}> = [
  { name: `string literal`, expression: `'alias'`, domain: [`string`] },
  { name: `empty string`, expression: `''`, domain: [`string`] },
  { name: `string value`, expression: `String(1)`, domain: [`string`] },
  { name: `undefined`, expression: `undefined`, domain: [`undefined`] },
  {
    name: `optional string`,
    expression: `maybe`,
    domain: [`string`, `undefined`],
  },
  { name: `number`, expression: `1`, domain: [`number`] },
  { name: `null`, expression: `null`, domain: [`null`] },
  { name: `boolean`, expression: `true`, domain: [`boolean`] },
  { name: `symbol`, expression: `Symbol('scope')`, domain: [`symbol`] },
  {
    name: `string or number`,
    expression: `stringOrNumber`,
    domain: [`string`, `number`],
  },
]

// Read targets, each with the domain that it accepts.
const targets: ReadonlyArray<{ type: string; domain: ReadonlyArray<Atom> }> = [
  { type: `string | undefined`, domain: [`string`, `undefined`] },
  { type: `string`, domain: [`string`] },
  { type: `undefined`, domain: [`undefined`] },
  {
    type: `string | number | undefined`,
    domain: [`string`, `number`, `undefined`],
  },
  {
    type: `unknown`,
    domain: [`string`, `undefined`, `number`, `null`, `boolean`, `symbol`],
  },
]

const subjects = [
  `constructor call`,
  `parameter write`,
  `property read`,
  `parameter read`,
] as const
type Subject = (typeof subjects)[number]
type History = { field: Field[`name`]; subject: Subject }
const histories: Array<History> = fields.flatMap(({ name }) =>
  subjects.map((subject) => ({ field: name, subject })),
)

type Candidate = {
  line: number
  name: string
  admitted: boolean
  text: string
}
type Plan = History & { source: string; candidates: Array<Candidate> }

// The fixed alias that precedes a bindingId argument is itself admitted.
function constructorCall(field: Field, argument: string) {
  return field.parameter === 1
    ? `new IR.PropRef([\`a\`], ${argument})`
    : `new IR.PropRef([\`a\`], \`a\`, ${argument})`
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// Set inclusion over hand-written domains; see the opening comment.

const within = (inner: ReadonlyArray<Atom>, outer: ReadonlyArray<Atom>) =>
  inner.every((atom) => outer.includes(atom))

function candidatesOf({ field: name, subject }: History) {
  const field = fields.find((entry) => entry.name === name)!
  const parameter = `ConstructorParameters<typeof IR.PropRef>[${field.parameter}]`
  const writes = values.map((value) => ({
    name: value.name,
    admitted: within(value.domain, publicDomain),
    statement:
      subject === `constructor call`
        ? `${constructorCall(field, value.expression)}`
        : `const written: ${parameter} = ${value.expression}`,
  }))
  const reads = targets.map((target) => ({
    name: target.type,
    admitted: within(publicDomain, target.domain),
    statement: `const read: ${target.type} = ${subject === `property read` ? `ref.${name}` : `parameter`}`,
  }))
  const chosen =
    subject === `constructor call`
      ? [
          // An omitted optional argument is always admitted.
          {
            name: `omitted`,
            admitted: true,
            statement:
              field.parameter === 1
                ? `new IR.PropRef([\`a\`])`
                : `new IR.PropRef([\`a\`], \`a\`)`,
          },
          ...writes,
        ]
      : subject === `parameter write`
        ? writes
        : reads
  return { parameter, chosen }
}

function resolvePlan(history: History): Plan {
  const { parameter, chosen } = candidatesOf(history)
  const header = [
    `import { IR } from '@tanstack/db'`,
    `declare const maybe: string | undefined`,
    `declare const stringOrNumber: string | number`,
    `declare const ref: IR.PropRef`,
    `declare const parameter: ${parameter}`,
  ]
  // Each candidate sits in its own block, so a repeated name is legal.
  const candidates = chosen.map((candidate, index): Candidate => ({
    line: header.length + index + 1,
    name: candidate.name,
    admitted: candidate.admitted,
    text: `{ ${candidate.statement} }`,
  }))
  return {
    ...history,
    candidates,
    source: [...header, ...candidates.map(({ text }) => text)].join(`\n`),
  }
}

function admissionModel(plan: Plan) {
  const rejected = plan.candidates
    .filter(({ admitted }) => !admitted)
    .map(({ line }) => line)
  const reached = [
    ...new Set(
      plan.candidates.map(
        ({ admitted }) =>
          `${plan.field} ${plan.subject} ${admitted ? `admits` : `rejects`}`,
      ),
    ),
  ]
  return { rejected, reached }
}

// ---------------------------------------------------------------------------
// Production driver: the TypeScript compiler over the public source entry
// ---------------------------------------------------------------------------

const packageRoot = resolve(process.cwd())
const filename = resolve(packageRoot, `tests/query/__generated-public-ir.ts`)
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

// Every diagnostic is recorded as plain data: its file (the generated
// consumer, another file by name, or none), line, code and message.
function compileDriver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
) {
  generated = plan.source
  const program = ts.createProgram([filename], options, host, previous)
  previous = program
  const diagnostics = [
    ...parsed.errors,
    ...ts.getPreEmitDiagnostics(program),
  ].map((diagnostic) => ({
    file:
      diagnostic.file === undefined
        ? `(no file)`
        : diagnostic.file.fileName === filename
          ? `(generated consumer)`
          : relative(packageRoot, diagnostic.file.fileName),
    line:
      diagnostic.file && diagnostic.start !== undefined
        ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line +
          1
        : undefined,
    code: diagnostic.code,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ` `),
  }))
  observe(`diagnostics`, diagnostics)
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------

const law = `The public IR.PropRef sourceAlias and bindingId admit exactly string | undefined: a constructor argument or parameter write outside that domain is rejected on its own line, a read into a target that does not contain it is rejected, and no other diagnostic appears.`

type Diagnostic = {
  file: string
  line: number | undefined
  code: number
  message: string
}

function checkAdmission(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof admissionModel>,
) {
  const diagnostics = (trace.find(
    ({ checkpoint }) => checkpoint === `diagnostics`,
  )?.value ?? []) as ReadonlyArray<Diagnostic>
  const foreign = diagnostics.filter(
    ({ file, line }) =>
      file !== `(generated consumer)` ||
      !plan.candidates.some((candidate) => candidate.line === line),
  )
  if (foreign.length > 0)
    return violation(
      `diagnostics`,
      `a diagnostic fell outside every candidate line`,
      law,
      { actual: foreign, expected: [] },
    )
  const rejected = [
    ...new Set(diagnostics.map(({ line }) => line as number)),
  ].sort((left, right) => left - right)
  const owed = [...expected.rejected].sort((left, right) => left - right)
  if (JSON.stringify(rejected) === JSON.stringify(owed)) return pass
  const describe = (lines: ReadonlyArray<number>) =>
    plan.candidates
      .filter(({ line }) => lines.includes(line))
      .map(({ name }) => name)
  return violation(
    `diagnostics`,
    `the compiler rejected a different set of candidates`,
    law,
    { actual: describe(rejected), expected: describe(owed) },
  )
}

// Calibrations feed a wrong diagnostic set to the same check: a lost
// rejection, and an extra one on an admitted line.
const calibrations = [
  {
    name: `rejects an admitted symbol source alias`,
    law,
    history: { enumerated: `sourceAlias constructor call` },
    corrupt: (trace: ReadonlyArray<Observation>, plan: Plan) => {
      const symbol = plan.candidates.find(({ name }) => name === `symbol`)!
      return trace.map((entry) =>
        entry.checkpoint === `diagnostics`
          ? {
              ...entry,
              value: (entry.value as Array<Diagnostic>).filter(
                ({ line }) => line !== symbol.line,
              ),
            }
          : entry,
      )
    },
  },
  {
    name: `rejects a public read that narrows to string`,
    law,
    history: { enumerated: `sourceAlias property read` },
    corrupt: (trace: ReadonlyArray<Observation>, plan: Plan) => {
      const wide = plan.candidates.find(
        ({ name }) => name === `string | undefined`,
      )!
      return trace.map((entry) =>
        entry.checkpoint === `diagnostics`
          ? {
              ...entry,
              value: [
                ...(entry.value as Array<Diagnostic>),
                {
                  file: `(generated consumer)`,
                  line: wide.line,
                  code: 2322,
                  message: `calibration`,
                },
              ],
            }
          : entry,
      )
    },
  },
]

oracleProperty({
  id: `public-ir.prop-ref-alias-types`,
  law: {
    statement: law,
    authority: `The published IR.PropRef reference (docs/reference/@tanstack/namespaces/IR/classes/PropRef.md): constructor (path, sourceAlias?: string, bindingId?: string), readonly sourceAlias?: string and readonly bindingId?: string. The selected-result scope overload is @internal and outside the public surface.`,
    limits: `Source entry only, under the package tsconfig; built declarations, npm resolution and runtime values are separate receivers. Ten hand-typed value forms and five read targets; the path parameter and other IR classes are outside this owner.`,
  },
  owns: [`src/query/ir.ts#PropRef`],
  histories: {
    enumerated: histories,
    states: fields.flatMap(({ name }) =>
      subjects.flatMap((subject) =>
        [`admits`, `rejects`].map((outcome) => `${name} ${subject} ${outcome}`),
      ),
    ),
  },
  label: ({ field, subject }) => `${field} ${subject}`,
  resolve: resolvePlan,
  model: admissionModel,
  reached: (_plan, _trace, expected) => expected.reached,
  driver: compileDriver,
  check: checkAdmission,
  calibrations,
  timeout: 240_000,
})
