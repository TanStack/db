import assert from 'node:assert/strict'
import { test } from 'node:test'
import ts from 'typescript'
import { propertyNames } from './mangle-property-names.mjs'

const names = (text) =>
  propertyNames(
    ts.createSourceFile('fixture.ts', text, ts.ScriptTarget.Latest, true),
  )
test('keeps every static property spelling and ignores local-only names', () => {
  const source = `
    interface I { a: number; b(): void }
    enum E { r }
    class C { c = 0; d() {}; get e() {}; set f(value) {}; constructor(private g: number) {} }
    const { h: local, i, ...rest } = input
    const object = { j: local, k() {}, l, ['m']: 1 }
    object.n; object?.o; object['p']; const key = 'q'; object[key]
  `
  assert.deepEqual([...names(source)].sort(), 'abcdefghijklmnopqr'.split(''))
  assert.equal(names(source).has('local'), false)
  assert.equal(names(source).has('rest'), false)
  assert.equal(names(source).has('value'), false)
})
test('reserves a local spelling as soon as a property also uses it', () => {
  assert.equal(names('const a = 1; const b = a').has('a'), false)
  for (const use of [
    'object.a',
    '({ a: 1 })',
    '({ a })',
    'object["a"]',
    'const { a } = object',
  ])
    assert.equal(names(`const a = 1; ${use}`).has('a'), true, use)
})
