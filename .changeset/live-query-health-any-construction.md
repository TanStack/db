---
'@tanstack/db': patch
---

A live query built with `DbClient.collection()`, with `createCollection(liveQueryCollectionOptions(...))`, or with those options spread and their `utils` replaced now lists its sources in `collection.health`, as one built with `createLiveQueryCollection` does. Before, its health tree had no sources, so a source's sync error after readiness never reached the query's health tree or `isSyncError`.

A live query or Effect that reads such a query now also waits for it in a transaction that writes several of its sources. Before, it could publish two change batches for one transaction, the first with a joined row missing one side, then retract that row.
