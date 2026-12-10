import { expect, it } from 'vitest'
import {
  observeComparison,
  recordedComparison,
  rejectAt,
} from './ordered-comparison-oracle.js'
import type { Observation } from '../oracle-property.js'

it(`retains an authored judgment error through the native comparison adapter`, async () => {
  const history = {}
  const observations: Array<Observation> = []
  const error = new Error(`the request ledger rejects the observed release`)

  await expect(
    observeComparison(
      history,
      (checkpoint, value) => observations.push({ checkpoint, value }),
      () => rejectAt(`request ownership`, error),
    ),
  ).rejects.toBe(error)

  const verdict = recordedComparison(history, observations)
  expect(verdict).toEqual({
    kind: `violation`,
    checkpoint: `request ownership`,
    difference: error.message,
    cause: error,
  })
  if (verdict.kind === `violation`) expect(verdict.cause).toBe(error)
})

it(`finds a passing judgment after reach and transport observations`, async () => {
  const history = {}
  const observations: Array<Observation> = [
    { checkpoint: `reach`, value: `offset continuation answered` },
    {
      checkpoint: `continuation encodings`,
      value: [{ actual: `offset`, offset: 1 }],
    },
  ]
  await observeComparison(
    history,
    (checkpoint, value) => observations.push({ checkpoint, value }),
    () => {},
  )
  expect(recordedComparison(history, observations)).toEqual({ kind: `pass` })
})

it(`finds an authored failed judgment after reach observations and keeps its cause`, async () => {
  const history = {}
  const observations: Array<Observation> = [
    { checkpoint: `reach`, value: `a source prefix was served` },
  ]
  const error = new Error(`a source row is missing`)
  await expect(
    observeComparison(
      history,
      (checkpoint, value) => observations.push({ checkpoint, value }),
      () => rejectAt(`source prefix after refetch`, error, `source prefix`),
    ),
  ).rejects.toBe(error)
  expect(recordedComparison(history, observations)).toEqual({
    kind: `violation`,
    law: `source prefix at source prefix after refetch`,
    checkpoint: `source prefix after refetch`,
    difference: error.message,
    cause: error,
  })
})

it(`leaves an unmarked runtime error with its driver when metadata precedes it`, async () => {
  const history = {}
  const observations: Array<Observation> = [
    { checkpoint: `reach`, value: `provider invoked` },
  ]
  const error = new Error(`provider setup failed`)
  await expect(
    observeComparison(
      history,
      (checkpoint, value) => observations.push({ checkpoint, value }),
      () => {
        throw error
      },
    ),
  ).rejects.toBe(error)
  expect(recordedComparison(history, observations)).toEqual({ kind: `pass` })
})
