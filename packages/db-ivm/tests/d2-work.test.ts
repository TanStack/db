import { expect, it } from 'vitest'
import { D2 } from '../src/d2.js'

it(`rejects an unfinalized graph with no pending input`, () => {
  expect(() => new D2().run()).toThrow(`Graph not finalized`)
})
