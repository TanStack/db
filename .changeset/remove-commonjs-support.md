---
'@tanstack/angular-db': major
'@tanstack/browser-db-sqlite-persistence': major
'@tanstack/capacitor-db-sqlite-persistence': major
'@tanstack/cloudflare-durable-objects-db-sqlite-persistence': major
'@tanstack/convex-db-collection': major
'@tanstack/db': major
'@tanstack/db-ivm': major
'@tanstack/db-sqlite-persistence-core': major
'@tanstack/electric-db-collection': major
'@tanstack/electron-db-sqlite-persistence': major
'@tanstack/expo-db-sqlite-persistence': major
'@tanstack/node-db-sqlite-persistence': major
'@tanstack/offline-transactions': major
'@tanstack/powersync-db-collection': major
'@tanstack/powersync-direct-db-collection': major
'@tanstack/query-db-collection': major
'@tanstack/react-db': major
'@tanstack/react-native-db-sqlite-persistence': major
'@tanstack/react-router-with-db': major
'@tanstack/rxdb-db-collection': major
'@tanstack/supabase-db-collection': major
'@tanstack/tauri-db-sqlite-persistence': major
'@tanstack/trailbase-db-collection': major
'@tanstack/vue-db': major
---

Ship ECMAScript modules only and remove CommonJS builds and runtime `require` exports. Use `import` or dynamic `import()` to load TanStack DB packages.

Upgrade core, framework bindings, and Collection adapters together. Older adapter CommonJS builds can accept the new core's prerelease peer range but fail to load it; pin a compatible older dependency set if those builds must remain.

`@tanstack/db` now uses its declared `@tanstack/pacer-lite` dependency instead of an inlined copy.
