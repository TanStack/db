---
'@tanstack/db': patch
---

Fix lazy join demand losing established coverage when a churn replacement rejects during a truncate or reload replay. A rejected union replacement resolved its `ready` promise without settling, so the demand controller retired the superseded segments — aborting their replay acquisitions and unloading their leases — before the replay's verdict. The superseded coverage now stays live until the verdict, and a later demand retries the same union (#2593).

While the source shows a failed first load, a demand change now also starts the acquisitions law 10 asks for (growth or a churn union) without a request when a held key's coverage is still unresolved — an open request error whose latest load belongs to the still-open replay. The parked acquisition joins the open replay, so the replay's verdict is decided by a fresh acquisition instead of sealing the aborted load's stand-in and clearing the key's error early.
