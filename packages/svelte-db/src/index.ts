import SvelteDbProvider from './DbProvider.svelte'
import type { Component } from 'svelte'
import type { DbProviderProps } from './db-context.js'

// Re-export all public APIs
export * from './useLiveQuery.svelte.js'
export * from './useLiveInfiniteQuery.svelte.js'
export { useDbClient, useOptionalDbClient } from './db-context.js'
// Give the package declaration a type that plain TypeScript can resolve.
export const DbProvider: Component<
  DbProviderProps,
  Record<never, never>,
  ''
> = SvelteDbProvider
export type DbProvider = ReturnType<typeof DbProvider>

// Re-export everything from @tanstack/db
export * from '@tanstack/db'

// Re-export some stuff explicitly to ensure the type & value is exported
export type { Collection } from '@tanstack/db'
export { createTransaction } from '@tanstack/db'
