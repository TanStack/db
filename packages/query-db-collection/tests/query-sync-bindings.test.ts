import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, it } from 'vitest'

// The private runtime wire is positional to keep both eager and lazy chunks
// small. TypeScript cannot detect a swap between same-typed slots. Compare
// their source names as well, including the one property-to-local alias.
function bindingOrder(
  file: string,
  text = readFileSync(new URL(file, import.meta.url), 'utf8'),
): Array<string> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  let names: Array<string> | undefined
  const name = (node: ts.Expression): string => {
    if (ts.isAsExpression(node)) return name(node.expression)
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isIdentifier(node)) return node.text
    throw new Error(`Unexpected runtime binding: ${node.getText(source)}`)
  }
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.name.text === 'bindings') {
        const value = node.initializer
        if (
          !value ||
          !ts.isAsExpression(value) ||
          !ts.isArrayLiteralExpression(value.expression)
        )
          throw new Error('Runtime bindings must remain a literal wire')
        names = value.expression.elements.map(name)
      } else if (
        node.initializer?.getText(source) === 'bindings' &&
        ts.isArrayBindingPattern(node.name)
      ) {
        names = node.name.elements.map((element) => {
          if (
            !ts.isBindingElement(element) ||
            element.initializer ||
            element.dotDotDotToken ||
            !ts.isIdentifier(element.name)
          )
            throw new Error('Runtime receivers must be plain identifiers')
          return element.name.getText(source)
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!names) throw new Error('Missing runtime bindings')
  return names
}

it('wires every runtime dependency to its named receiver', () => {
  expect(bindingOrder('../src/query.ts')).toEqual(
    bindingOrder('../src/query-sync.ts'),
  )
})

// Calibrate the source parser separately from product behavior. A default or
// rest receiver changes the value supplied by the caller's literal wire.
it.each(['enabled = false', '...enabled', '{ enabled }', '[enabled]'])(
  'rejects a nonplain runtime receiver: %s',
  (receiver) => {
    expect(() =>
      bindingOrder('fixture.ts', `const [${receiver}] = bindings`),
    ).toThrow('Runtime receivers must be plain identifiers')
  },
)
it('retains the enabled property-to-local alias', () => {
  expect(
    bindingOrder(
      'fixture.ts',
      'const bindings = [observerDefaults.enabled] as const',
    ),
  ).toEqual(bindingOrder('fixture.ts', 'const [enabled] = bindings'))
})
