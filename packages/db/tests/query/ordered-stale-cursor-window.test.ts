/** Ordinary controls of this receiving driver's data and failure boundaries.
 * They replay its shared driver/model/check; they add no ordered-window answers.
 * The source-only proposal has not executed these controls.
 */
import { describe, expect, test, vi } from 'vitest'
import { CollectionImpl } from '../../src/collection/index.js'
import {
  checkStaleCursorWindow,
  receiveStaleCursorWindow,
  staleCursorWindowModel,
} from './ordered-stale-cursor-window-oracle.js'
import type { StaleCursorWindowHistory } from './ordered-stale-cursor-window-oracle.js'
import type { Observation } from '../oracle-config.js'

const history: StaleCursorWindowHistory = {
  direction: 'asc',
  firstId: 1,
  keySpacing: 1,
  translation: 0,
  spacing: 1,
}
const publicCuts = ['initial', 'shrink', 'final'] as const
const originalCleanup = CollectionImpl.prototype.cleanup

// A successful cursor/tie trace uses the framework's plain-data subset. This
// ordinary receiving control also checks nested request operands, not just rows.
function requirePlain(value: unknown): void {
  if (value === null || value === undefined) return
  if (['number', 'string', 'boolean'].includes(typeof value)) return
  if (Array.isArray(value)) {
    for (const entry of value) requirePlain(entry)
    return
  }
  expect(typeof value).toBe('object')
  expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
  for (const entry of Object.values(value as Record<string, unknown>))
    requirePlain(entry)
}
describe('stale cursor receiving failure fidelity', () => {
  test('records a successful cursor and tie as plain data', async () => {
    const observations: Array<Observation> = []
    await receiveStaleCursorWindow(history, (checkpoint, value) => {
      requirePlain(value)
      observations.push({ checkpoint, value })
    })
    expect(
      checkStaleCursorWindow(
        history,
        observations,
        staleCursorWindowModel(history),
      ),
    ).toEqual({ kind: 'pass' })
    const trace = observations.find(
      ({ checkpoint }) => checkpoint === 'receiving trace',
    )?.value as {
      answers: Array<{
        scope: { cursor?: unknown; where?: unknown; ordered: boolean }
      }>
    }
    expect(trace.answers.some(({ scope }) => scope.cursor !== undefined)).toBe(
      true,
    )
    expect(
      trace.answers.some(
        ({ scope }) => !scope.ordered && scope.where !== undefined,
      ),
    ).toBe(true)
  }, 30_000)

  for (const cut of ['initial', 'shrink'] as const) {
    test(`keeps the ${cut} semantic cut beside a later native read failure`, async () => {
      const native = new Error('native source read after public cut')
      const observations: Array<Observation> = []
      const originalGet = CollectionImpl.prototype.get
      let armed = false
      let triggered = false
      let outcome: unknown
      const spy = vi
        .spyOn(CollectionImpl.prototype, 'get')
        .mockImplementation(function (this: CollectionImpl, key) {
          if (armed && this.id.startsWith('stale-cursor-window-')) {
            armed = false
            triggered = true
            throw native
          }
          return originalGet.call(this, key)
        })
      try {
        await receiveStaleCursorWindow(history, (checkpoint, value) => {
          const selected = checkpoint === `${cut} public window`
          observations.push({
            checkpoint,
            value: selected
              ? { ...(value as Record<string, unknown>), rows: [] }
              : value,
          })
          if (selected) armed = true
        })
      } catch (error) {
        outcome = error
      } finally {
        spy.mockRestore()
      }
      expect(triggered).toBe(true)
      expect(outcome).toBe(native)
      expect(
        checkStaleCursorWindow(
          history,
          observations,
          staleCursorWindowModel(history),
        ),
      ).toMatchObject({
        kind: 'violation',
        law: 'complete ordered window',
        checkpoint: `${cut} public window`,
      })
    }, 30_000)
  }

  for (const cut of publicCuts) {
    for (const cleanupFault of [false, true]) {
      for (const corruptRows of [false, true]) {
        test(`preserves ${cut} observer identity with cleanup=${cleanupFault} and wrong rows=${corruptRows}`, async () => {
          const first = new Error('first public observer failure')
          const later = new Error('later observer failure')
          const cleanup = new Error('distinct native cleanup failure')
          const observations: Array<Observation> = []
          const cleaned: Array<string> = []
          let threw = false
          let callbacksAfterThrow = 0
          let outcome: unknown
          const spy = vi
            .spyOn(CollectionImpl.prototype, 'cleanup')
            .mockImplementation(async function (this: CollectionImpl, options) {
              await originalCleanup.call(this, options)
              cleaned.push(this.id)
              if (cleanupFault && this.id.startsWith('stale-cursor-window-'))
                throw cleanup
            })
          try {
            await receiveStaleCursorWindow(history, (checkpoint, value) => {
              if (threw) {
                callbacksAfterThrow++
                throw later
              }
              const selected = checkpoint === `${cut} public window`
              observations.push({
                checkpoint,
                value:
                  selected && corruptRows
                    ? { ...(value as Record<string, unknown>), rows: [] }
                    : value,
              })
              if (selected) {
                threw = true
                throw first
              }
            })
          } catch (error) {
            outcome = error
          } finally {
            spy.mockRestore()
          }
          expect(CollectionImpl.prototype.cleanup).toBe(originalCleanup)
          expect(threw).toBe(true)
          expect(callbacksAfterThrow).toBe(0)
          expect(
            cleaned.some((id) => id.startsWith('stale-cursor-window-')),
          ).toBe(true)
          expect(
            cleaned.some((id) => id.startsWith('stale-cursor-consumer-')),
          ).toBe(true)
          if (cleanupFault) {
            expect(outcome).toBeInstanceOf(AggregateError)
            const combined = outcome as AggregateError
            expect(combined.cause).toBe(first)
            expect(combined.errors).toEqual([first, cleanup])
          } else expect(outcome).toBe(first)
          const verdict = checkStaleCursorWindow(
            history,
            observations,
            staleCursorWindowModel(history),
          )
          expect(verdict.kind).toBe('violation')
          if (verdict.kind !== 'violation') return
          if (corruptRows) {
            expect(verdict.law).toBe('complete ordered window')
            expect(verdict.checkpoint).toBe(`${cut} public window`)
            expect(
              observations.some(
                ({ checkpoint }) => checkpoint === verdict.checkpoint,
              ),
            ).toBe(true)
          } else {
            // No product mismatch: the exact raw observer error must decide.
            expect(verdict.law).toBe('constructed reach')
            expect(
              observations.some(
                ({ checkpoint }) => checkpoint === verdict.checkpoint,
              ),
            ).toBe(false)
          }
        }, 30_000)
      }
    }
    test(`keeps the ${cut} semantic cut beside a later cleanup failure`, async () => {
      const cleanup = new Error('cleanup after a completed semantic cut')
      const observations: Array<Observation> = []
      let outcome: unknown
      const spy = vi
        .spyOn(CollectionImpl.prototype, 'cleanup')
        .mockImplementation(async function (this: CollectionImpl, options) {
          await originalCleanup.call(this, options)
          if (this.id.startsWith('stale-cursor-window-')) throw cleanup
        })
      try {
        await receiveStaleCursorWindow(history, (checkpoint, value) => {
          observations.push({
            checkpoint,
            value:
              checkpoint === `${cut} public window`
                ? { ...(value as Record<string, unknown>), rows: [] }
                : value,
          })
        })
      } catch (error) {
        outcome = error
      } finally {
        spy.mockRestore()
      }
      expect(outcome).toBe(cleanup)
      const verdict = checkStaleCursorWindow(
        history,
        observations,
        staleCursorWindowModel(history),
      )
      expect(verdict).toMatchObject({
        kind: 'violation',
        law: 'complete ordered window',
        checkpoint: `${cut} public window`,
      })
      expect(
        observations.some(
          ({ checkpoint }) => checkpoint === `${cut} public window`,
        ),
      ).toBe(true)
    }, 30_000)
  }
})
