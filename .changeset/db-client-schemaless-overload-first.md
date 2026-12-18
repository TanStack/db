---
'@tanstack/db': patch
---

`DbClient.collection` lists its schema-less overloads before the StandardSchema ones, so a collection without a schema keeps its row type on TypeScript 7.1. There, the StandardSchema overload accepted a schema-less descriptor with `T = never` and the collection became `Collection<never>`.
