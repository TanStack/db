---
'@tanstack/offline-transactions': patch
---

Fix the executor stopping for good after one failed outbox removal. When removing a settled transaction from storage failed (for example with `QuotaExceededError`), every later transaction rejected with that error, even after storage worked again, and nothing queued was sent. The executor now retries the failed removal on the next commit, without sending the settled transaction again, and resumes once it succeeds. While storage still fails, new transactions keep rejecting with the storage error.
