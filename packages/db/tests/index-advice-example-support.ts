import { runInNewContext } from 'node:vm'
import ts from 'typescript'

export type IndexAdviceSelection = {
  selection?: string
  orderedIndexType?: boolean
  compareOptions?: {
    direction?: unknown
    nulls?: unknown
    stringSort?: unknown
  }
  failure?: string
}

// Extract the example call from its surrounding prose. A stub createIndex
// runs its selector against plain fixture data without fixing selector syntax.
export function selectWithSuggestedIndex(
  message: string,
  rows: ReadonlyArray<object>,
): IndexAdviceSelection {
  const start = message.search(/\bcreateIndex\s*\(/)
  if (start < 0) return { failure: `No createIndex example` }
  const script = ts.createSourceFile(
    `suggested-index.js`,
    message.slice(start),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  )
  const first = script.statements[0]
  // A sentence ending after the call can parse as a property access. Keep
  // only the actual call whose selector the developer would copy.
  function findExample(node: ts.Node): ts.CallExpression | undefined {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === `createIndex`
    )
      return node
    return ts.forEachChild(node, findExample)
  }
  const example = first && findExample(first)
  if (!example) return { failure: `Invalid createIndex example` }
  try {
    const result: unknown = runInNewContext(
      `
        class BasicIndex {}
        class BTreeIndex {}
        const createIndex = (select, config) => ({
          values: ${JSON.stringify(rows)}.map(select),
          orderedIndexType: config?.indexType === BasicIndex || config?.indexType === BTreeIndex,
          compareOptions: config?.options?.compareOptions,
        })
        JSON.stringify(${example.getText(script)})
      `,
      Object.create(null),
      { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } },
    )
    if (typeof result !== `string`)
      return { failure: `The example returned no serialized selection` }
    const { values, ...configuration } = JSON.parse(result) as {
      values: Array<unknown>
      orderedIndexType: boolean
      compareOptions?: IndexAdviceSelection[`compareOptions`]
    }
    return { selection: JSON.stringify(values), ...configuration }
  } catch (error) {
    return { failure: String(error) }
  }
}
