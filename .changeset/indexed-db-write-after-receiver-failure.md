---
'@tanstack/db': patch
---

Fix IndexedDB saves rejecting after they were persisted once a cross-tab read had failed. The failed sync run closed its `BroadcastChannel` but kept it as the channel later writes posted to, so every later save threw `InvalidStateError: Channel is closed` after the row was already on disk. Later writes now notify other tabs through a send-only channel and resolve normally.
