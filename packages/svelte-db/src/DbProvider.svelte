<script lang="ts">
  import { onMount } from 'svelte'
  import { setDbClientContext, useDbContext } from './db-context.js'
  import type { DbProviderProps } from './db-context.js'

  let {
    client,
    hydrating = useDbContext()?.hydrating ?? false,
    children,
  }: DbProviderProps = $props()

  // The host supplies hydration intent. New children after this provider's
  // mount read live rows, even while transported server snapshots are retained.
  let initialHydration = true
  setDbClientContext(
    () => client,
    () => initialHydration && hydrating,
  )
  onMount(() => {
    initialHydration = false
  })
</script>

{@render children?.()}
