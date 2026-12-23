/**
 * This oracle owns the packed ESM public barrel's type boundary, src/index.ts.
 * Generated consumers retain their row fields and key domain; schema imports
 * accept input values, while exports return output values.
 *
 * ```ts
 * collection.insert(row) // → accepts the declared row fields and key type
 * collection.get(key) // → accepts the declared key type
 * utils.importData(inputRows) // → accepts schema input, including before a transform
 * utils.exportData() // → returns schema output, including after a transform
 * ```
 * Authority: docs/collections/indexed-db-collection.md, Options and Utilities.
 * A string-to-Date schema cannot accept its output as input without conversion.
 * The independent type law is primitive-domain equality, applied to generated
 * assignment and call contexts. TypeScript supplies the actual acceptance.
 *
 * Histories vary the ESM resolver, string/number key domain, scalar field type,
 * and field name. Every program tries every scalar source kind at each public
 * boundary. It also checks string/Date schema domains. Constructions guarantee
 * all three resolvers and both key domains in fixed and random campaigns.
 * Programs compile against installed tarballs without aliases or skipLibCheck.
 *
 * Limits: current TypeScript, scalar fields, one required key and value field,
 * and a string-to-Date schema. Unions, optional fields, and arbitrary transforms
 * remain outside this packaging receiver. Source-level type tests stay separate.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import fc from 'fast-check'
import ts from 'typescript'
import { beforeAll } from 'vitest'
import { differs, oracleProperty, pass } from '../../tests/oracle-property'
import { createPackedConsumer } from './packed-consumer'
import type { Observation } from '../../tests/oracle-property'

type Kind = 'string' | 'number' | 'boolean' | 'Date'
type History = {
  mode: 'Node16' | 'NodeNext' | 'Bundler'
  key: 'string' | 'number'
  value: 'string' | 'number' | 'boolean'
  field: string
}
type Operation =
  | 'insert'
  | 'get'
  | 'read'
  | 'import'
  | 'export'
  | 'schema-import'
  | 'schema-export'
type Domain = 'row' | 'key' | 'schema-input' | 'schema-output'
type Candidate = {
  operation: Operation
  domain: Domain
  kind: Kind
  label: string
}
const kinds: Array<Kind> = ['string', 'number', 'boolean', 'Date']
const operations: Array<{ operation: Operation; domain: Domain }> = [
  { operation: 'insert', domain: 'row' },
  { operation: 'get', domain: 'key' },
  { operation: 'read', domain: 'row' },
  { operation: 'import', domain: 'row' },
  { operation: 'export', domain: 'row' },
  { operation: 'schema-import', domain: 'schema-input' },
  { operation: 'schema-export', domain: 'schema-output' },
]
const candidates: Array<Candidate> = operations.flatMap(
  ({ operation, domain }) =>
    kinds.map((kind) => ({
      operation,
      domain,
      kind,
      label: `${operation}:${kind}`,
    })),
)

let consumer: ReturnType<typeof createPackedConsumer>
beforeAll(() => {
  consumer = createPackedConsumer()
  return consumer.cleanup
}, 120_000)

// The destination's declared domain alone decides acceptance. No production
// type, compiler result, or printed type participates in this model.
function rejectedCases(history: History): Array<string> {
  const domains: Record<Domain, Kind> = {
    row: history.value,
    key: history.key,
    'schema-input': 'string',
    'schema-output': 'Date',
  }
  return candidates
    .filter(({ domain, kind }) => kind !== domains[domain])
    .map((candidate) => candidate.label)
    .sort()
}

const literal: Record<Kind, string> = {
  string: "'typed'",
  number: '17',
  boolean: 'true',
  Date: 'new Date()',
}

// This constructs call/assignment contexts, not expectations. Each candidate
// has a distinct source line, so unrelated declaration errors cannot count as
// the intended rejection and a widened public type loses required errors.
function source(history: History) {
  const field = JSON.stringify(history.field)
  const row = (kind: Kind) =>
    `{ id: ${literal[history.key]}, [${field}]: ${literal[kind]} }`
  const rowType = (kind: Kind) => `{ id: ${history.key}; ${field}: ${kind} }`
  const lines = [
    "import { createCollection, createIndexedDB, indexedDBCollectionOptions } from '@tanstack/db'",
    "import type { StandardSchemaV1 } from '@standard-schema/spec'",
    `type Row = ${rowType(history.value)}`,
    `declare const schema: StandardSchemaV1<{ id: ${history.key}; date: string }, { id: ${history.key}; date: Date }>`,
    'async function consumer() {',
    "const db = await createIndexedDB({ name: 'typed', version: 1, stores: ['rows'] })",
    `const collection = createCollection(indexedDBCollectionOptions<Row, ${history.key}>({ db, name: 'rows', getKey: row => row.id }))`,
    `const configured = createCollection(indexedDBCollectionOptions({ db, name: 'rows', schema, getKey: row => row.id }))`,
    'const utils = configured.utils',
  ]
  const labels = new Map<number, string>()
  for (const [index, candidate] of candidates.entries()) {
    const { operation, kind } = candidate
    let expression: string
    switch (operation) {
      case 'insert':
        expression = `collection.insert(${row(kind)})`
        break
      case 'get':
        expression = `collection.get(${literal[kind]})`
        break
      case 'read':
        expression = `const output${index}: ${kind} | undefined = collection.get(${literal[history.key]})?.[${field}]`
        break
      case 'import':
        expression = `await collection.utils.importData([${row(kind)}])`
        break
      case 'export':
        expression = `const output${index}: Array<${rowType(kind)}> = await collection.utils.exportData()`
        break
      case 'schema-import':
        expression = `await utils.importData([{ id: ${literal[history.key]}, date: ${literal[kind]} }])`
        break
      case 'schema-export':
        expression = `const output${index}: Array<{ id: ${history.key}; date: ${kind} }> = await utils.exportData()`
        break
    }
    labels.set(lines.length, candidate.label)
    lines.push(expression)
  }
  lines.push('}')
  return { text: lines.join('\n'), labels }
}

function compileConsumer(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  fault:
    | 'none'
    | 'schema-output-as-input'
    | 'schema-overload-output-as-input' = 'none',
) {
  const input = join(consumer.root, 'types.mts')
  const generated = source(history)
  const declarationPath = join(
    consumer.root,
    'node_modules/@tanstack/db/dist/esm/indexed-db.d.ts',
  )
  const original =
    fault === 'none' ? undefined : readFileSync(declarationPath, 'utf8')
  try {
    if (original !== undefined) {
      const signature =
        fault === 'schema-output-as-input'
          ? 'importData: (items: Array<TInsertInput>)'
          : 'IndexedDBCollectionUtils<InferSchemaOutput<T>, InferSchemaInput<T>>'
      const count = fault === 'schema-output-as-input' ? 1 : 2
      if (original.split(signature).length !== count + 1)
        throw new Error(
          'The schema-input mutant must match its public declaration boundary',
        )
      const replacement =
        fault === 'schema-output-as-input'
          ? 'importData: (items: Array<TItem>)'
          : 'IndexedDBCollectionUtils<InferSchemaOutput<T>, InferSchemaOutput<T>>'
      writeFileSync(
        declarationPath,
        original.replaceAll(signature, replacement),
      )
    }
    writeFileSync(input, generated.text)
    const program = ts.createProgram([input], {
      target: ts.ScriptTarget.ES2022,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      module:
        history.mode === 'Node16'
          ? ts.ModuleKind.Node16
          : history.mode === 'NodeNext'
            ? ts.ModuleKind.NodeNext
            : ts.ModuleKind.ESNext,
      moduleResolution:
        history.mode === 'Node16'
          ? ts.ModuleResolutionKind.Node16
          : history.mode === 'NodeNext'
            ? ts.ModuleResolutionKind.NodeNext
            : ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: false,
      types: [],
      noEmit: true,
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    observe(
      'compiler rejections',
      diagnostics
        .map((diagnostic) => {
          if (
            diagnostic.file?.fileName === input &&
            diagnostic.start !== undefined
          ) {
            const line = diagnostic.file.getLineAndCharacterOfPosition(
              diagnostic.start,
            ).line
            const label = generated.labels.get(line)
            if (label) return label
          }
          return ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
        })
        .sort(),
    )
    recordCompilerReach(program, input, history.field, observe)
  } finally {
    try {
      rmSync(input, { force: true })
    } finally {
      if (original !== undefined) writeFileSync(declarationPath, original)
    }
  }
}

// Reach comes from the compiler's resolved ESM module, selected resolver and
// the public Collection.get signature. Authored labels alone supply no reach.
function recordCompilerReach(
  program: ts.Program,
  input: string,
  field: string,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const sourceFile = program.getSourceFile(input)
  if (!sourceFile) return
  const checker = program.getTypeChecker()
  const imported = sourceFile.statements.find(
    (statement): statement is ts.ImportDeclaration =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === '@tanstack/db',
  )
  const resolved =
    imported &&
    checker
      .getSymbolAtLocation(imported.moduleSpecifier)
      ?.declarations?.some((declaration) =>
        declaration
          .getSourceFile()
          .fileName.replaceAll('\\', '/')
          .endsWith('/node_modules/@tanstack/db/dist/esm/index.d.ts'),
      )
  if (!resolved) return
  observe('reach', 'ESM declarations resolved')
  const modes = new Map<ts.ModuleResolutionKind, History['mode']>([
    [ts.ModuleResolutionKind.Node16, 'Node16'],
    [ts.ModuleResolutionKind.NodeNext, 'NodeNext'],
    [ts.ModuleResolutionKind.Bundler, 'Bundler'],
  ])
  const mode = modes.get(program.getCompilerOptions().moduleResolution!)
  if (mode) observe('reach', mode)
  let collection: ts.VariableDeclaration | undefined
  let schemaOptions: ts.CallExpression | undefined
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'collection'
    )
      collection = node
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'configured' &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const options = node.initializer.arguments[0]
      if (options && ts.isCallExpression(options)) schemaOptions = options
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  if (
    schemaOptions &&
    checker
      .getResolvedSignature(schemaOptions)
      ?.declaration?.getSourceFile()
      .fileName.replaceAll('\\', '/')
      .endsWith('/node_modules/@tanstack/db/dist/esm/indexed-db.d.ts')
  )
    observe('reach', 'configured schema overload resolved')
  if (!collection) return
  const collectionType = checker.getTypeAtLocation(collection.name)
  const get = collectionType.getProperty('get')
  const signature =
    get &&
    checker.getTypeOfSymbolAtLocation(get, collection).getCallSignatures()[0]
  const parameter = signature?.parameters[0]
  if (!signature || !parameter) return
  const key = checker.getTypeOfSymbolAtLocation(parameter, collection)
  if (key.flags & ts.TypeFlags.StringLike) observe('reach', 'string key')
  if (key.flags & ts.TypeFlags.NumberLike) observe('reach', 'number key')
  const row = checker.getNonNullableType(signature.getReturnType())
  const property = row.getProperty(field)
  if (!property) return
  const value = checker.getTypeOfSymbolAtLocation(property, collection)
  if (value.flags & ts.TypeFlags.StringLike) observe('reach', 'string field')
  if (value.flags & ts.TypeFlags.NumberLike) observe('reach', 'number field')
  if (value.flags & ts.TypeFlags.BooleanLike) observe('reach', 'boolean field')
}

const law = 'packed ESM type domains'
oracleProperty({
  id: 'indexeddb.package.esm-types',
  law: {
    statement:
      'For every generated ESM consumer, TypeScript accepts exactly the scalar row, key, schema-input and schema-output values in the declared public domains.',
    authority:
      'docs/collections/indexed-db-collection.md: Options, Schema Validation and Utilities; the former portable-declarations test; conversion requested 2026-12-23.',
    limits:
      'Current TypeScript; Node16, NodeNext and Bundler ESM; required scalar fields and string-to-Date schemas, without unions or optional fields.',
  },
  owns: ['src/index.ts'],
  histories: {
    arbitrary: fc.record({
      mode: fc.constantFrom(
        'Node16' as const,
        'NodeNext' as const,
        'Bundler' as const,
      ),
      key: fc.constantFrom('string' as const, 'number' as const),
      value: fc.constantFrom(
        'string' as const,
        'number' as const,
        'boolean' as const,
      ),
      field: fc.constantFrom(
        'name',
        'value',
        'field.with.dots',
        'space in field',
      ),
    }),
    runs: 25,
    fixedSeeds: [20261223],
    fixed: (['Node16', 'NodeNext', 'Bundler'] as const).map((mode) => ({
      name: `original ${mode} ESM consumer`,
      history: {
        mode,
        key: 'number' as const,
        value: 'string' as const,
        field: 'value' as const,
      },
    })),
    states: [
      'ESM declarations resolved',
      'configured schema overload resolved',
      'Node16',
      'NodeNext',
      'Bundler',
      'string key',
      'number key',
      'string field',
      'number field',
      'boolean field',
    ],
    constructed: [
      {
        name: 'Node16 string keys',
        enters: [
          'ESM declarations resolved',
          'configured schema overload resolved',
          'Node16',
          'string key',
          'string field',
        ],
        build: (base): History => ({
          ...base,
          mode: 'Node16',
          key: 'string',
          value: 'string',
        }),
      },
      {
        name: 'NodeNext number keys',
        enters: [
          'ESM declarations resolved',
          'configured schema overload resolved',
          'NodeNext',
          'number key',
          'number field',
        ],
        build: (base): History => ({
          ...base,
          mode: 'NodeNext',
          key: 'number',
          value: 'number',
        }),
      },
      {
        name: 'Bundler ESM',
        enters: [
          'ESM declarations resolved',
          'configured schema overload resolved',
          'Bundler',
          'boolean field',
        ],
        build: (base): History => ({
          ...base,
          mode: 'Bundler',
          value: 'boolean',
        }),
      },
    ],
  },
  model: rejectedCases,
  driver: compileConsumer,
  check: (history, observations, expected) =>
    differs(
      'compiler rejections',
      law,
      observations
        .filter((entry) => entry.checkpoint === 'compiler rejections')
        .map((entry) => entry.value),
      [expected],
    ) ??
    differs(
      'receiving reach',
      'constructed reach',
      observations
        .filter((entry) => entry.checkpoint === 'reach')
        .map((entry) => entry.value)
        .sort(),
      [
        'ESM declarations resolved',
        'configured schema overload resolved',
        history.mode,
        `${history.key} key`,
        `${history.value} field`,
      ].sort(),
    ) ??
    pass,
  calibrations: [
    {
      name: 'erased row and schema types lose required rejections',
      law,
      history: { constructed: 'Node16 string keys' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'compiler rejections'
            ? { ...entry, value: [] }
            : entry,
        ),
    },
    {
      name: 'schema output cannot replace the import input domain',
      law,
      history: { constructed: 'Node16 string keys' },
      driver: (history, observe) =>
        compileConsumer(history, observe, 'schema-output-as-input'),
    },
    {
      name: 'configured schema overload cannot import its output domain',
      law,
      history: { constructed: 'Node16 string keys' },
      driver: (history, observe) =>
        compileConsumer(history, observe, 'schema-overload-output-as-input'),
    },
    ...(
      [
        ['ESM declarations resolved', 'Node16 string keys'],
        ['configured schema overload resolved', 'Node16 string keys'],
        ['Node16', 'Node16 string keys'],
        ['string key', 'Node16 string keys'],
        ['string field', 'Node16 string keys'],
        ['NodeNext', 'NodeNext number keys'],
        ['number key', 'NodeNext number keys'],
        ['number field', 'NodeNext number keys'],
        ['Bundler', 'Bundler ESM'],
        ['boolean field', 'Bundler ESM'],
      ] as const
    ).map(([state, construction]) => ({
      name: `missing ${state} reach is rejected`,
      law: 'constructed reach',
      history: { constructed: construction },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== 'reach' || entry.value !== state,
        ),
    })),
  ],
})
