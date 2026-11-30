// Resolve the public export and compare it with the declaration generated from the component.
import type { DbProvider } from '@tanstack/svelte-db'
import type SourceProvider from '../dist/DbProvider.svelte.d.ts'
import type { DbClient } from '@tanstack/db'
import type { Component, Snippet } from 'svelte'

type Equal<Left, Right> =
  (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2
    ? true
    : false
type Assert<T extends true> = T
type PublicProvider = typeof DbProvider
type ExpectedProvider = Component<
  { client: DbClient; hydrating?: boolean; children?: Snippet },
  Record<never, never>,
  ''
>
export type PublicContract = Assert<Equal<PublicProvider, ExpectedProvider>>
export type AgreesWithComponent = Assert<
  Equal<PublicProvider, typeof SourceProvider>
>
export type InstanceContract = Assert<
  Equal<DbProvider, ReturnType<ExpectedProvider>>
>
