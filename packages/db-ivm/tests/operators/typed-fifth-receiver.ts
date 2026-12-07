import { writeFileSync } from 'node:fs'
import { D2, TopKWithFractionalIndexOperator } from '../../src/index.js'

type Row = { id: number }
const observations = [1, 2, 15].map((count) => {
  const graph = new D2()
  const input = graph.newInput<[number, Row]>()
  const writer = graph.newInput<[number, [Row, string]]>().writer
  let size!: () => number
  const operator = new TopKWithFractionalIndexOperator<number, Row, number>(
    input.connectReader(),
    writer,
    (a, b) => a - b,
    {
      valueExtractor: (row) => row.id,
      setSizeCallback: (getSize) => {
        size = () => getSize()
      },
    },
  )
  // All types come through the public class; no TopKState import or cast.
  type Touched = NonNullable<Parameters<typeof operator.processElement>[4]>
  type Result = Parameters<typeof operator.processElement>[3]
  const outerTouched: Touched = new Set()
  const nestedTouched: Touched = new Set()
  const result: Result = []
  let fired = false
  const prototype = Object.create(Array.prototype)
  Object.defineProperty(prototype, '0', {
    configurable: true,
    set(this: Result, delta: Result[number]) {
      Object.defineProperty(this, '0', {
        value: delta,
        writable: true,
        enumerable: true,
        configurable: true,
      })
      Object.setPrototypeOf(this, Array.prototype)
      fired = true
      operator.processElement(count, { id: count }, 1, this, nestedTouched)
    },
  })
  Object.setPrototypeOf(result, prototype)
  for (let key = 0; key < count; key++)
    operator.processElement(key, { id: key }, 1, result, outerTouched)
  for (const state of outerTouched) state.flush(result)
  const relation = () => {
    const masses = new Map<number, number>()
    for (const [[key], weight] of result)
      masses.set(key, (masses.get(key) ?? 0) + weight)
    return [...masses]
      .filter(([, weight]) => weight !== 0)
      .sort((a, b) => a[0] - b[0])
  }
  const outerReturn = { size: size(), relation: relation() }
  for (const state of nestedTouched) state.flush(result)
  return {
    count,
    fired,
    nestedTouched: nestedTouched.size,
    outerReturn,
    explicitNestedFlushReturn: { size: size(), relation: relation() },
  }
})
writeFileSync(
  process.argv[2]!,
  JSON.stringify({ observations }, null, 2) + '\n',
)
