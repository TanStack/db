# @tanstack/convex-db-collection

## 1.0.0-rc.1.11

### Patch Changes

- Updated dependencies [[`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`a422810`](https://github.com/TanStack/db/commit/a422810215c72d841ae3bca0eb7d289879597d6a), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`3d1dc8f`](https://github.com/TanStack/db/commit/3d1dc8f1999ce341d6c5d84d9e51d9bd4bb91b02), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043), [`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043)]:
  - @tanstack/db@1.0.0-rc.1.11
  - @tanstack/offline-transactions@1.2.1

## 1.0.0-rc.1.10

### Patch Changes

- Updated dependencies [[`876fb87`](https://github.com/TanStack/db/commit/876fb877218291c0d6bacee648cde30db8971255), [`32f9278`](https://github.com/TanStack/db/commit/32f927878577ddcd33773a50c20d067611386a52), [`afa53c0`](https://github.com/TanStack/db/commit/afa53c04a56479900040b12606a0466f19483e21)]:
  - @tanstack/db@1.0.0-rc.1.10
  - @tanstack/offline-transactions@1.2.1

## 1.0.0-rc.1.9

### Patch Changes

- Fix ordered on-demand pagination when the first sort column has ties. ([#2557](https://github.com/TanStack/db/pull/2557))

  - Ordered live queries now acquire the complete leading-value tie before they continue. The next request's offset counts every source row through the settled boundary, also when a joined filter or a tie makes that prefix longer than the window.
  - A successful prefix retires the settled prefixes it covers: those with a smaller or equal limit from the same ordered source.
  - A change to a later sort column no longer starts a broader acquisition when the settled tie already proves the window.
  - Index range optimization requires the index to support each bound operation of a compound range and reads only the tightest bounds. A range comparison with a `null` or `undefined` operand selects no index candidates, which matches query evaluation.
  - Reverse-direction index reads with nulls last no longer gather the whole nullish group when the page ends before it.
  - Query collections report `invalidateLoadedSubsets()` once the refetch writes are accepted, compare page ends on every sort column, and repair when an empty page gains rows.
  - On-demand Convex collections apply a change to a loaded range at once, also while a request still waits for a later page. A successful mutation handler no longer settles before its own delete or update is visible.

- Updated dependencies [[`3249a92`](https://github.com/TanStack/db/commit/3249a92ae9d3bba30891c8f1ab4a83892645e1c2), [`30ba93c`](https://github.com/TanStack/db/commit/30ba93c087e65a306d4b191ad398287947c859a4), [`0b53950`](https://github.com/TanStack/db/commit/0b539501be38762c895345d11dafe6af41b170dc)]:
  - @tanstack/db@1.0.0-rc.1.9
  - @tanstack/offline-transactions@1.2.1

## 1.0.0-rc.1.8

### Patch Changes

- Updated dependencies [[`191f411`](https://github.com/TanStack/db/commit/191f411cd194150fccaf32779989a2281fd02fe6)]:
  - @tanstack/db@1.0.0-rc.1.8
  - @tanstack/offline-transactions@1.2.1

## 1.0.0-rc.1.7

### Patch Changes

- Updated dependencies [[`caa134a`](https://github.com/TanStack/db/commit/caa134ab43aa9d0f39180654af4522bc1ee1233e), [`c54b6f3`](https://github.com/TanStack/db/commit/c54b6f30ba7af9b146cdbcc7797ffc7035124629), [`bc9de77`](https://github.com/TanStack/db/commit/bc9de77d60d3602f02dc5c1ace0520ab7784cd26), [`777ead8`](https://github.com/TanStack/db/commit/777ead8611e3329af54a4c451122e91344796e1e)]:
  - @tanstack/db@1.0.0-rc.1.7
  - @tanstack/offline-transactions@1.2.1

## 1.0.0-rc.1.6

### Patch Changes

- Make the TypeScript peer dependency optional so JavaScript consumers do not automatically install the compiler. Keep the existing minimum version requirement for projects that install TypeScript. ([#2417](https://github.com/TanStack/db/pull/2417))

- Preserve restored and accepted rows when Convex applies partial results. Stop native PowerSync tracking after row decoding fails and preserve unrestricted demand when filtered demands join. Require fresh TrailBase events to confirm each mutation. ([#2446](https://github.com/TanStack/db/pull/2446))

- Updated dependencies [[`55e8692`](https://github.com/TanStack/db/commit/55e8692a78c6ef4b6b58dff05c1e8cd2d5d7d260), [`83c8ebd`](https://github.com/TanStack/db/commit/83c8ebdf60d8a3bd5d2e2aa8c12870023691c634), [`01f7b32`](https://github.com/TanStack/db/commit/01f7b324cd6ff6445e986f5b765d28fd73e7f5ac)]:
  - @tanstack/db@1.0.0-rc.1.6
  - @tanstack/offline-transactions@1.2.1

## 1.0.0-rc.1.5

### Patch Changes

- Updated dependencies [[`522f657`](https://github.com/TanStack/db/commit/522f65777a42673a1befcb8169854002894d15c0), [`a86aa43`](https://github.com/TanStack/db/commit/a86aa430418572a4834972aa60b7d6a18e2e08ba), [`0e1a1c1`](https://github.com/TanStack/db/commit/0e1a1c116ecd055acefcee85b3862de2cf5c102a), [`6ec538e`](https://github.com/TanStack/db/commit/6ec538ecd3c8a966e6a1e93d88b82023021a47a4)]:
  - @tanstack/db@1.0.0-rc.1.5
  - @tanstack/offline-transactions@1.2.1

## 1.0.0-rc.1.4

### Patch Changes

- Updated dependencies [[`bfb660a`](https://github.com/TanStack/db/commit/bfb660a1e8074064cd1fd93a645273c17aaec98c)]:
  - @tanstack/db@1.0.0-rc.1.4
  - @tanstack/offline-transactions@1.2.0

## 1.0.0-rc.1.3

### Patch Changes

- Updated dependencies [[`8a31870`](https://github.com/TanStack/db/commit/8a318707b2debe080195ae422a63982d118cf72f), [`70a744b`](https://github.com/TanStack/db/commit/70a744b3a4022b6df41b9717108f3e44b999af46)]:
  - @tanstack/db@1.0.0-rc.1.3
  - @tanstack/offline-transactions@1.2.0

## 1.0.0-rc.1.2

### Patch Changes

- Release the Convex query subscription when a Collection's first load fails, or when a later acceptance failure stops the sync run, instead of keeping it until cleanup. A new subscription no longer fails from an error the Convex client cached for its query before it subscribed, such as a restart right after a failed run; it waits for the server's result, also when the server's answer arrives before the client replays the cached error. `awaitSync` during that wait no longer fails the run from the cached error. While the latest result is a failure, `awaitSync` rejects with the reported failure instead of reporting it again. ([#2336](https://github.com/TanStack/db/pull/2336))

- Updated dependencies [[`30e8546`](https://github.com/TanStack/db/commit/30e85464ed2b9b12c5f10981a062427a1fc8daaa), [`a3c4d06`](https://github.com/TanStack/db/commit/a3c4d0676621cc7df4d242bdfe31815509add734), [`035a526`](https://github.com/TanStack/db/commit/035a5260ef994ce3aabed77a3f09b35c71482a9a), [`baabf57`](https://github.com/TanStack/db/commit/baabf57a0f110d57ad9bb7b81148466b18fbe0d1), [`9be51e0`](https://github.com/TanStack/db/commit/9be51e037f6c092bc9625f9b5b4b7e23eb4fa5fe), [`a3c4d06`](https://github.com/TanStack/db/commit/a3c4d0676621cc7df4d242bdfe31815509add734), [`85392bd`](https://github.com/TanStack/db/commit/85392bd1d349aa3bb77c9c11ffba671f0b2d2a84), [`9be3c4e`](https://github.com/TanStack/db/commit/9be3c4ed2c8d9762d3837e38d8869483d50b07f6)]:
  - @tanstack/db@1.0.0-rc.1.2
  - @tanstack/offline-transactions@1.2.0

## 1.0.0-rc.1.1

### Patch Changes

- Updated dependencies [[`bfd1da1`](https://github.com/TanStack/db/commit/bfd1da1a7e752d66fd667adfd3cdf54f60732b22), [`a2f3465`](https://github.com/TanStack/db/commit/a2f346596c34faa7e65211134194337bd2e0007d), [`9cfa11f`](https://github.com/TanStack/db/commit/9cfa11fc712866f8f276e85762865ebb8bd49cbe)]:
  - @tanstack/db@1.0.0-rc.1.1
  - @tanstack/offline-transactions@1.2.0

## 1.0.0-rc.1

### Major Changes

- Release the first 1.0 candidate. Remove deprecated pre-1.0 APIs and give ([#2171](https://github.com/TanStack/db/pull/2171))
  published row metadata precedence over colliding selected fields. Structured
  source spreads and direct source-row returns keep source attribution; new
  functional objects and other projections receive output Collection metadata.
  Keep the two packages accidentally released as stable 1.x on their stable
  release lines. Both stable minor releases require `@tanstack/db@^1.0.0-rc.0`
  for the RC health and restoration settlement APIs; upgrade DB with them.

  Remove Query Collection’s automatic refetch after mutation handlers. Handlers
  return `Promise<void>` and must await `collection.utils.refetch()` or write
  confirmed data with the `write*` utilities; `{ refetch: false }` is removed.

### Minor Changes

- Add a Convex collection adapter with typed query subscriptions, full-row sync, automatic reactive pagination with on-demand windows for a fixed ordered query, durable offline mutation replay, optimistic mutation handlers, and support for both Convex JavaScript and React clients. ([#2230](https://github.com/TanStack/db/pull/2230))

  Add opt-in mutation codecs to the durable outbox while preserving the default wire format and retaining unreadable codec records for recovery.

### Patch Changes

- Updated dependencies [[`db476b8`](https://github.com/TanStack/db/commit/db476b8ed9755e0c0b10b833d187354b4c63585c), [`5649a07`](https://github.com/TanStack/db/commit/5649a07d468117891193c2e4cde9c7706308b1cd), [`43d4ef6`](https://github.com/TanStack/db/commit/43d4ef65cfe5c3cfbce6c56891795cd36a73cc37), [`7538afd`](https://github.com/TanStack/db/commit/7538afd2fa838340aaa63fca8b221154eb0b1572), [`a07cd73`](https://github.com/TanStack/db/commit/a07cd73739c1f135e658f38621de27f336004d11), [`6c1ca8f`](https://github.com/TanStack/db/commit/6c1ca8f8f9efe437d3cea61b5b9d0a086e2a5e34), [`30175be`](https://github.com/TanStack/db/commit/30175be483fa70799da579e2c407fb7ed9f2b435), [`4c39add`](https://github.com/TanStack/db/commit/4c39add293adb65b4f5537628849f97083a31531), [`1640de8`](https://github.com/TanStack/db/commit/1640de834bca0588f91432ea80a0f4569157e9dc), [`367ea7c`](https://github.com/TanStack/db/commit/367ea7c11e7dee5ca48ba524e55da2a6935d55fb), [`7d9ed02`](https://github.com/TanStack/db/commit/7d9ed02e085d11e871e4b6424d47e3c0d7073023), [`45eeef8`](https://github.com/TanStack/db/commit/45eeef81a7c64966473315558f46e8a53b00e462)]:
  - @tanstack/offline-transactions@1.2.0
  - @tanstack/db@1.0.0-rc.1
