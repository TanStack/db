# @tanstack/browser-db-sqlite-persistence

## 1.0.0-rc.1.11

### Patch Changes

- Updated dependencies [[`8866937`](https://github.com/TanStack/db/commit/8866937b342390d4fb40c5fe29328a4d2933b043)]:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.11

## 1.0.0-rc.1.10

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.10

## 1.0.0-rc.1.9

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.9

## 1.0.0-rc.1.8

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.8

## 1.0.0-rc.1.7

### Patch Changes

- Updated dependencies [[`c54b6f3`](https://github.com/TanStack/db/commit/c54b6f30ba7af9b146cdbcc7797ffc7035124629), [`bc9de77`](https://github.com/TanStack/db/commit/bc9de77d60d3602f02dc5c1ace0520ab7784cd26)]:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.7

## 1.0.0-rc.1.6

### Patch Changes

- Make the TypeScript peer dependency optional so JavaScript consumers do not automatically install the compiler. Keep the existing minimum version requirement for projects that install TypeScript. ([#2417](https://github.com/TanStack/db/pull/2417))

- Updated dependencies [[`e462d35`](https://github.com/TanStack/db/commit/e462d35cdd7aeef5de4e646538bd1594a94d8425), [`83c8ebd`](https://github.com/TanStack/db/commit/83c8ebdf60d8a3bd5d2e2aa8c12870023691c634), [`e462d35`](https://github.com/TanStack/db/commit/e462d35cdd7aeef5de4e646538bd1594a94d8425)]:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.6

## 1.0.0-rc.1.5

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.5

## 1.0.0-rc.1.4

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.4

## 1.0.0-rc.1.3

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.3

## 1.0.0-rc.1.2

### Patch Changes

- Updated dependencies [[`b190945`](https://github.com/TanStack/db/commit/b190945965e2d7ed51bcc04885283961a5ad4c50)]:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.2

## 1.0.0-rc.1.1

### Patch Changes

- Updated dependencies [[`9cfa11f`](https://github.com/TanStack/db/commit/9cfa11fc712866f8f276e85762865ebb8bd49cbe)]:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1.1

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

### Patch Changes

- Ship wa-sqlite WebAssembly as a separate asset that the browser loads automatically, instead of inlining it in the OPFS worker. In Vite development, the package finds its assets without configuration; production builds drop that lookup. An install that Vite cannot resolve by package name, or a worker from another installed version of the package, now reports `PersistenceUnavailableError`, and excluding the package from pre-bundling fixes it. ([#2103](https://github.com/TanStack/db/pull/2103))

- Add `SQLiteConnectionClosedError`. A browser OPFS connection now rejects requests made after close starts with this error instead of `InvalidPersistedCollectionConfigError`. ([#2213](https://github.com/TanStack/db/pull/2213))

- Reject pending OPFS requests when closing the SQLite connection, including when the worker reports a close error. Close now stops accepting requests when it starts, and concurrent `close()` calls share one outcome. The OPFS worker handles one request at a time, so close waits for earlier queries instead of failing while one waits for the OPFS access handle. ([#2213](https://github.com/TanStack/db/pull/2213))

- Updated dependencies [[`45c3329`](https://github.com/TanStack/db/commit/45c33292b2c4f09a63f856a829c1e15ca2b470aa), [`205ab71`](https://github.com/TanStack/db/commit/205ab7158d81680c3cc4f06cd9ebe62b30911a5a), [`43d4ef6`](https://github.com/TanStack/db/commit/43d4ef65cfe5c3cfbce6c56891795cd36a73cc37), [`6bf0e86`](https://github.com/TanStack/db/commit/6bf0e86dbc12e903ef28bb6711968ad06b5d5036), [`4c39add`](https://github.com/TanStack/db/commit/4c39add293adb65b4f5537628849f97083a31531), [`4c39add`](https://github.com/TanStack/db/commit/4c39add293adb65b4f5537628849f97083a31531), [`205ab71`](https://github.com/TanStack/db/commit/205ab7158d81680c3cc4f06cd9ebe62b30911a5a), [`7d9ed02`](https://github.com/TanStack/db/commit/7d9ed02e085d11e871e4b6424d47e3c0d7073023), [`b052e91`](https://github.com/TanStack/db/commit/b052e91c79201ee376771f99503566e736e3d0dd), [`45eeef8`](https://github.com/TanStack/db/commit/45eeef81a7c64966473315558f46e8a53b00e462)]:
  - @tanstack/db-sqlite-persistence-core@1.0.0-rc.1

## 0.2.37

### Patch Changes

- Updated dependencies [[`5a1b286`](https://github.com/TanStack/db/commit/5a1b286910bdf56917a76732ba160c99d7b1ad66)]:
  - @tanstack/db-sqlite-persistence-core@0.4.12

## 0.2.36

### Patch Changes

- Updated dependencies [[`92b11b0`](https://github.com/TanStack/db/commit/92b11b006edc46cea23ae4423046bf9eb29fc50e)]:
  - @tanstack/db-sqlite-persistence-core@0.4.11

## 0.2.35

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.4.10

## 0.2.34

### Patch Changes

- Recover persisted on-demand Electric and Query collections after cache claim loss by rotating their SQLite cache and reloading active subsets. Fence retired provider work and expired claims, preserve warm runs on their claimed cache generation, and forward claim lifetime options through SQLite host factories. Require explicit eager or claim-bound managed targets for SQLite adapter data operations, and forward them through Electron IPC protocol v6. Bare collection IDs no longer work at this lower-level adapter boundary. ([#2069](https://github.com/TanStack/db/pull/2069))

- Updated dependencies [[`cda9d6a`](https://github.com/TanStack/db/commit/cda9d6a731e93777f1c8bfdab7d9e22f70e80dc6), [`6fa60aa`](https://github.com/TanStack/db/commit/6fa60aa7ada4d418f85cd745c9eea0af3de0efb4), [`5d2a4b0`](https://github.com/TanStack/db/commit/5d2a4b00cffa8d8b9a1b89f708b4b71c2ff46ff3)]:
  - @tanstack/db-sqlite-persistence-core@0.4.9

## 0.2.33

### Patch Changes

- Keep source-backed persisted Collections usable when a writer tab closes after a commit but before its reply. Certify the original transaction with the new writer and reload peers without duplicating unchanged row events. ([#2088](https://github.com/TanStack/db/pull/2088))

  Forward exact-ID reconciliation through the Electron persistence bridge and require matching protocol v4 peers.

- Updated dependencies [[`8b0e1de`](https://github.com/TanStack/db/commit/8b0e1defb0ecf98ead912b3a906995398a30b510)]:
  - @tanstack/db-sqlite-persistence-core@0.4.8

## 0.2.32

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.4.7

## 0.2.31

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.4.6

## 0.2.30

### Patch Changes

- Updated dependencies [[`5b9d434`](https://github.com/TanStack/db/commit/5b9d4340455201a42748f6ec951d543050c51d6f), [`a37e69a`](https://github.com/TanStack/db/commit/a37e69ab6aa35fd6a2a72d727de2b5168d10b1a0), [`4777d20`](https://github.com/TanStack/db/commit/4777d205dfe292b81d047d3886d7a149f3e44552)]:
  - @tanstack/db-sqlite-persistence-core@0.4.5

## 0.2.29

### Patch Changes

- Updated dependencies [[`dbffea1`](https://github.com/TanStack/db/commit/dbffea1fd4dcba669e4bb959629e2837c3970fbe), [`b6c8540`](https://github.com/TanStack/db/commit/b6c85403cf60aa10e2328f27b3adb04aae718eac), [`4b83aa7`](https://github.com/TanStack/db/commit/4b83aa7e18742a036cc55ef9570e3a9d1d222074), [`eac6e8b`](https://github.com/TanStack/db/commit/eac6e8b6a6150b8e48bdbe61365bceec1e768eb1)]:
  - @tanstack/db-sqlite-persistence-core@0.4.4

## 0.2.28

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.4.3

## 0.2.27

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.4.2

## 0.2.26

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.4.1

## 0.2.25

### Patch Changes

- Updated dependencies [[`9c62ac3`](https://github.com/TanStack/db/commit/9c62ac3782779dc2a91335dd834ad8eb907db109), [`c0d123b`](https://github.com/TanStack/db/commit/c0d123b86aeb2942d0a2a70a050bf10a3b3dda48)]:
  - @tanstack/db-sqlite-persistence-core@0.4.0

## 0.2.24

### Patch Changes

- Browser OPFS database opening previously waited without a deadline. It now rejects after 30 seconds by default and terminates the pending worker instead of acquiring the database later. Set `timeoutMs: 0` to keep the previous unbounded wait, override the deadline with another value, or pass an `AbortSignal` to cancel a pending open. ([#1936](https://github.com/TanStack/db/pull/1936))

- Require coordinators to route complete committed transactions through the per-collection persistence owner, with named fail-stop errors for indeterminate commits and durability failures. Add clone-safe remote-subset leases with exact release, recursive wire validation, and matching Browser and Electron coordination. ([#1845](https://github.com/TanStack/db/pull/1845))

- Request an existing leader's route before the first coordinated write, without sending the mutation. Let leader election finish during scheduled hydration, and reject writes queued under a former leader before persistence. ([#1899](https://github.com/TanStack/db/pull/1899))

- Schedule ordinary persisted source commits before acquiring the browser writer lock, so they cannot deadlock with another Collection's hydration on a shared SQLite database. Add a real two-tab OPFS and live Electric recovery test for distinct schema versions and a torn legacy resume baseline. ([#1910](https://github.com/TanStack/db/pull/1910))

- Terminate OPFS workers on pagehide, including during initialization, and reject pending requests with AbortError. Include available VFS error details in SQLite open failures. Connections must be recreated when restoring a document from the back/forward cache. ([#1844](https://github.com/TanStack/db/pull/1844))

- Schedule complete SQLite hydration units fairly without holding coordinator work inside the local hydration scope. Fence stale startup rows after a coordinator reset. Preserve per-Collection leader adapter routing, mutation results across transport retries, terminal coordinator disposal, real-adapter restart order, and promise-discovered shared scheduling. ([#1868](https://github.com/TanStack/db/pull/1868))

- Preserve persisted resume integrity with atomic SQLite baseline evidence and stale-writer rejection, expose persistence sync metadata as one versioned capability, and refresh uncertified Electric baselines before publishing resumed data. ([#1846](https://github.com/TanStack/db/pull/1846))

  This changes the public persistence contracts: custom `PersistenceAdapter` implementations must now implement `loadResumeSnapshot`, and `SyncMetadataApi.persistence` is required with `null` explicitly representing no persistence. Custom sync wrappers that receive metadata must forward `metadata.persistence` unchanged so consumers receive either that sentinel or the complete versioned capability. A direct sync invocation may still omit the optional metadata object entirely, which consumers treat as no persistence. The Electron bridge now transports the atomic resume snapshot through IPC protocol v2; Electron main and renderer integrations must upgrade together because mixed v1/v2 peers fail closed. Node and React Native persistence instances that wrap one database handle now share transaction admission so concurrent collection startup cannot overlap transactions on that connection.

- Updated dependencies [[`6e151b0`](https://github.com/TanStack/db/commit/6e151b0e57d63e2535cdf8e02518690d453214bc), [`5108acf`](https://github.com/TanStack/db/commit/5108acf47a0724691a06af8a660014776f9cf716), [`fef53f8`](https://github.com/TanStack/db/commit/fef53f8be7f1cb68f00639a4c3206a6598663de4), [`4b9617c`](https://github.com/TanStack/db/commit/4b9617cfd36c4f0ec14ad55dd6eaa92a2e8c9a8d), [`f09868f`](https://github.com/TanStack/db/commit/f09868ffba3ea401a9b182cc90282435bf832e3c), [`d3c38c8`](https://github.com/TanStack/db/commit/d3c38c8f4e83cef4545e8011dc3419be1fcf527a), [`5218f0c`](https://github.com/TanStack/db/commit/5218f0c385f61ccfa08ff366fb6f487528702017), [`98639f0`](https://github.com/TanStack/db/commit/98639f03a0071ab712d2277ee7e59e33ec6c760d), [`2781581`](https://github.com/TanStack/db/commit/27815817c56b3bca1823703dbd9893a0ef86f6d2), [`3d96614`](https://github.com/TanStack/db/commit/3d96614547cca8b085e89d628c7aa585ac7ddc88), [`f473a36`](https://github.com/TanStack/db/commit/f473a36201abe9af43d36a83492a2649668756d8), [`510cb53`](https://github.com/TanStack/db/commit/510cb538c4706e21a4d70046bf2ab2753f47bfa8)]:
  - @tanstack/db-sqlite-persistence-core@0.3.0

## 0.2.23

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.23

## 0.2.22

### Patch Changes

- Updated dependencies [[`a378bd3`](https://github.com/TanStack/db/commit/a378bd3a65f6b9ed0c9a85f793b7dc2e2a59a313), [`ad043b7`](https://github.com/TanStack/db/commit/ad043b7455a5bdc549c36833bc72ddbe9ce8afed)]:
  - @tanstack/db-sqlite-persistence-core@0.2.22

## 0.2.21

### Patch Changes

- Updated dependencies [[`cfb01ce`](https://github.com/TanStack/db/commit/cfb01cee34de7d0378e008dc8c01c1df5253c1e2)]:
  - @tanstack/db-sqlite-persistence-core@0.2.21

## 0.2.20

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.20

## 0.2.19

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.19

## 0.2.18

### Patch Changes

- Updated dependencies [[`8c5838d`](https://github.com/TanStack/db/commit/8c5838ddd5f08b3c298d4458cae1ce599af80624)]:
  - @tanstack/db-sqlite-persistence-core@0.2.18

## 0.2.17

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.17

## 0.2.16

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.16

## 0.2.15

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.15

## 0.2.14

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.14

## 0.2.13

### Patch Changes

- Updated dependencies [[`4b9e8cd`](https://github.com/TanStack/db/commit/4b9e8cdf79551734cf526e6fa4bbdba42ec94575)]:
  - @tanstack/db-sqlite-persistence-core@0.2.13

## 0.2.12

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.12

## 0.2.11

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.11

## 0.2.10

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.10

## 0.2.9

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.9

## 0.2.8

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.8

## 0.2.7

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.7

## 0.2.6

### Patch Changes

- Updated dependencies [[`f7da776`](https://github.com/TanStack/db/commit/f7da77660b16cbfe30817fb5c938267d696c8d1c)]:
  - @tanstack/db-sqlite-persistence-core@0.2.6

## 0.2.5

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.5

## 0.2.4

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.4

## 0.2.3

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.3

## 0.2.2

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.2.2

## 0.2.1

### Patch Changes

- Use a safe `randomUUID` helper that falls back to `crypto.getRandomValues` when `crypto.randomUUID` is unavailable (non-secure browser contexts such as dev servers reached via a LAN IP over HTTP). Fixes #1541. ([#1593](https://github.com/TanStack/db/pull/1593))

- Updated dependencies [[`00389a4`](https://github.com/TanStack/db/commit/00389a47b258ad58fc3a03c5cc6f66957b9bd2d1)]:
  - @tanstack/db-sqlite-persistence-core@0.2.1

## 0.2.0

### Minor Changes

- SQLite persistence wrappers now prune the `applied_tx` replay log by default so SQLite files no longer grow without bound. When prune options are omitted, wrappers that construct the shared SQLite core adapter apply `appliedTxPruneMaxRows: 1_000` and `appliedTxPruneMaxAgeSeconds: 86_400` (24h). Both remain overridable, and passing `0` disables that limit. The defaults are exported as `DEFAULT_APPLIED_TX_PRUNE_MAX_ROWS` and `DEFAULT_APPLIED_TX_PRUNE_MAX_AGE_SECONDS` from the shared SQLite core package and re-exported by wrapper packages. ([#1572](https://github.com/TanStack/db/pull/1572))

  The shared SQLite core adapter now treats `applied_tx` as a bounded replay cache during `pullSince` recovery. If a recovery request starts before the retained replay window, `pullSince` returns `requiresFullReload: true` instead of returning partial deltas.

### Patch Changes

- Updated dependencies [[`58edb26`](https://github.com/TanStack/db/commit/58edb26e87de8d992594119e39a9daa6f80620f2)]:
  - @tanstack/db-sqlite-persistence-core@0.2.0

## 0.1.11

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.1.11

## 0.1.10

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.1.10

## 0.1.9

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.1.9

## 0.1.8

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.1.8

## 0.1.7

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.1.7

## 0.1.6

### Patch Changes

- Fix absolute worker path in bundled output by setting `base: './'` in vite config, so the OPFS worker URL resolves relative to the module via `import.meta.url` instead of being hardcoded to `/assets/...` ([#1436](https://github.com/TanStack/db/pull/1436))

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.1.6

## 0.1.5

### Patch Changes

- Updated dependencies []:
  - @tanstack/db-sqlite-persistence-core@0.1.5

## 0.1.4

### Patch Changes

- Fix workspace: dependency links that were incorrectly published to npm ([#1410](https://github.com/TanStack/db/pull/1410))

- Updated dependencies [[`b779b4e`](https://github.com/TanStack/db/commit/b779b4ec127dd3f6a2fef965c52d4ee876144d8b)]:
  - @tanstack/db-sqlite-persistence-core@0.1.4

## 0.1.3

### Patch Changes

- Fix workspace: dependency links that were incorrectly published to npm ([#1408](https://github.com/TanStack/db/pull/1408))

- Updated dependencies [[`287673d`](https://github.com/TanStack/db/commit/287673da28a9b760fa3f3b7dd993297c9217c894)]:
  - @tanstack/db-sqlite-persistence-core@0.1.3

## 0.1.2

### Patch Changes

- Fix workspace: dependency links that were incorrectly published to npm ([#1406](https://github.com/TanStack/db/pull/1406))

- Updated dependencies [[`99ad6b5`](https://github.com/TanStack/db/commit/99ad6b598729bd3bd7aef70b8f06dc4635c1f8ce)]:
  - @tanstack/db-sqlite-persistence-core@0.1.2

## 0.1.1

### Patch Changes

- feat(persistence): add SQLite-based offline persistence for collections ([#1358](https://github.com/TanStack/db/pull/1358))

  Adds a new persistence layer that durably stores collection data in SQLite, enabling applications to survive page reloads and app restarts across browser, Node, mobile, desktop, and edge runtimes.

  **Core persistence (`@tanstack/db-sqlite-persistence-core`)**
  - New package providing the shared SQLite persistence runtime: hydration, streaming, transaction tracking, and applied-tx pruning
  - SQLite core adapter with full query compilation, index management, and schema migration support
  - Portable conformance test contracts for runtime-specific adapters

  **Browser (`@tanstack/browser-db-sqlite-persistence`)**
  - New package for browser persistence via wa-sqlite backed by OPFS
  - Single-tab persistence with OPFS-based SQLite storage
  - `BrowserCollectionCoordinator` for multi-tab leader-election and cross-tab sync

  **Cloudflare Durable Objects (`@tanstack/cloudflare-durable-objects-db-sqlite-persistence`)**
  - New package for SQLite persistence in Cloudflare Durable Objects runtimes

  **Node (`@tanstack/node-db-sqlite-persistence`)**
  - New package for Node persistence via SQLite

  **Electron (`@tanstack/electron-db-sqlite-persistence`)**
  - New package providing Electron main and renderer persistence bridge helpers

  **Expo (`@tanstack/expo-db-sqlite-persistence`)**
  - New package for Expo persistence via `expo-sqlite`

  **React Native (`@tanstack/react-native-db-sqlite-persistence`)**
  - New package for React Native persistence via op-sqlite
  - Adapter with transaction deadlock prevention and runtime parity coverage

  **Capacitor (`@tanstack/capacitor-db-sqlite-persistence`)**
  - New package for Capacitor persistence via `@capacitor-community/sqlite`

  **Tauri (`@tanstack/tauri-db-sqlite-persistence`)**
  - New package for Tauri persistence via `@tauri-apps/plugin-sql`

- Updated dependencies [[`e0df07e`](https://github.com/TanStack/db/commit/e0df07e1eb2eefbc829407f337cee1d443a7e9b6), [`d351c67`](https://github.com/TanStack/db/commit/d351c677d687e667450138f66ab3bd0e11e7e347)]:
  - @tanstack/db-sqlite-persistence-core@0.1.1
