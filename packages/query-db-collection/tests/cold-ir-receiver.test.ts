import { QueryClient } from '@tanstack/query-core'
import { afterEach, expect, it, vi } from 'vitest'
import type * as Db from '@tanstack/db'
import type { LoadSubsetOptions } from '@tanstack/db'

afterEach(() => {
  vi.doUnmock('@tanstack/db')
  vi.restoreAllMocks()
  vi.resetModules()
})

it('retains the load refusal and clears the client when receiver cleanup also refuses', async () => {
  vi.resetModules()
  const cleanupFailure = new Error('receiver cleanup refused')
  const clear = vi.spyOn(QueryClient.prototype, 'clear')
  vi.doMock('@tanstack/db', async (original) => {
    const actual = await original<typeof Db>()
    return {
      ...actual,
      createCollection: (
        ...args: Parameters<typeof actual.createCollection>
      ) => {
        const receiver = actual.createCollection(...args)
        const cleanup = receiver.cleanup.bind(receiver)
        vi.spyOn(receiver, 'cleanup').mockImplementation(async () => {
          await cleanup()
          throw cleanupFailure
        })
        return receiver
      },
    }
  })
  const { receiveColdSubset } = await import('./cold-ir-receiver.js')
  const request = {
    where: { type: 'func', name: 'unrecognized', args: [] },
  } as unknown as LoadSubsetOptions
  const error: unknown = await receiveColdSubset(
    { id: 1, args: [] },
    request,
  ).catch((failure: unknown) => failure)
  expect(error).toBeInstanceOf(AggregateError)
  const aggregate = error as AggregateError
  expect(aggregate.cause).toMatchObject({
    name: 'QueryCompilationError',
    message: 'Unknown function: unrecognized',
  })
  expect(aggregate.errors).toEqual([aggregate.cause, cleanupFailure])
  expect(clear).toHaveBeenCalledOnce()
})
