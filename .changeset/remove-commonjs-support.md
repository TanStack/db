---
'@tanstack/angular-db': minor
'@tanstack/browser-db-sqlite-persistence': minor
'@tanstack/capacitor-db-sqlite-persistence': minor
'@tanstack/cloudflare-durable-objects-db-sqlite-persistence': minor
'@tanstack/convex-db-collection': minor
'@tanstack/db': minor
'@tanstack/db-ivm': minor
'@tanstack/db-sqlite-persistence-core': minor
'@tanstack/electric-db-collection': minor
'@tanstack/electron-db-sqlite-persistence': minor
'@tanstack/expo-db-sqlite-persistence': minor
'@tanstack/node-db-sqlite-persistence': minor
'@tanstack/offline-transactions': minor
'@tanstack/powersync-db-collection': minor
'@tanstack/powersync-direct-db-collection': minor
'@tanstack/query-db-collection': minor
'@tanstack/react-db': minor
'@tanstack/react-native-db-sqlite-persistence': minor
'@tanstack/react-router-with-db': minor
'@tanstack/rxdb-db-collection': minor
'@tanstack/supabase-db-collection': minor
'@tanstack/tauri-db-sqlite-persistence': minor
'@tanstack/trailbase-db-collection': minor
'@tanstack/vue-db': minor
---

Ship ECMAScript modules only and remove CommonJS builds and runtime `require` exports. Use `import` or dynamic `import()` to load TanStack DB packages.

Upgrade core, framework bindings, and Collection adapters together. Older adapter CommonJS builds can accept the new core's prerelease peer range but fail to load it; pin a compatible older dependency set if those builds must remain.

`@tanstack/db` now uses its declared `@tanstack/pacer-lite` dependency instead of an inlined copy.
