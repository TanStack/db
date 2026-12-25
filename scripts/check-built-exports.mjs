/**
 * Run from a package directory after its build. Fresh Node consumers load the
 * package's declared root import; optional arguments name function exports
 * that the consumer must receive.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const { name } = JSON.parse(readFileSync(`package.json`, `utf8`))
if (typeof name !== `string` || !name)
  throw new Error(`The built package must have a name.`)
const functions = process.argv.slice(2)
const source = `
const api = await import(${JSON.stringify(name)});
for (const name of ${JSON.stringify(functions)}) {
  if (typeof api[name] !== 'function') throw new Error('Missing built function export: ' + name);
}
`
execFileSync(process.execPath, [`--input-type=module`, `--eval`, source], {
  cwd: process.cwd(),
  stdio: `inherit`,
})
console.log(`Built ESM exports loaded: ${name}`)
