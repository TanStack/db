---
'@tanstack/db-sqlite-persistence-core': patch
'@tanstack/browser-db-sqlite-persistence': patch
---

Stop crashing persisted collections and live queries when in-flight browser OPFS SQLite operations abort on `pagehide`. Mark `pagehide`-disposed OPFS abort/closed errors so persistence treats them as a quiet shutdown instead of calling `_lifecycle.crash()`, while real storage failures and manual `close()` still crash as before.
