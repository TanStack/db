import { EventEmitter } from 'node:events'
import { expect, it } from 'vitest'
import { captureHostRejections } from './source-health-host-support.js'

it('keeps host failures visible on early exit and stops observing before cleanup', () => {
  const host = new EventEmitter()
  const reported: Array<unknown> = []
  host.on('unhandledRejection', (reason: unknown) => reported.push(reason))
  const observed = captureHostRejections(host)
  const rejection = new Error('operation rejection')
  const primary = new Error('driver stopped before comparison')
  let caught: unknown
  try {
    host.emit('unhandledRejection', rejection)
    throw primary
  } catch (error) {
    caught = error
  } finally {
    observed.restore()
  }
  expect(caught).toBe(primary)
  expect(reported).toEqual([rejection])
  expect(observed.errors).toEqual([rejection])
  expect(host.listenerCount('unhandledRejection')).toBe(1)

  const cleanup = new Error('cleanup rejection')
  host.emit('unhandledRejection', cleanup)
  expect(reported).toEqual([rejection, cleanup])
  expect(observed.errors).toEqual([rejection])
})
