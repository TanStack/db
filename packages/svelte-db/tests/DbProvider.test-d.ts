import { expectTypeOf, it } from 'vitest'
import type { DbClient } from '@tanstack/db'
import type { Component, Snippet } from 'svelte'
import type { DbProvider } from '../src/index.js'

it('exports DbProvider as a component and an instance type', () => {
  type ProviderComponent = typeof import('../src/index.js').DbProvider
  expectTypeOf<ProviderComponent>().toEqualTypeOf<
    Component<
      { client: DbClient; hydrating?: boolean; children?: Snippet },
      Record<never, never>,
      ''
    >
  >()
  expectTypeOf<DbProvider>().toEqualTypeOf<ReturnType<ProviderComponent>>()
})
