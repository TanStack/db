---
'@tanstack/db': minor
---

A change subscriber that throws no longer changes the writer's result. Like a DOM event listener, a subscriber only listens: every other subscriber still receives the change, the writer's call, `commit()`, `reload()` and the Collection status are unaffected, and each throw is reported as an uncaught error instead (#2602). A live-query subscription whose listener throws during setup or on its first data is cut off at the throw: its listener receives no later change, not even one already queued, while `subscribe()` still throws a setup failure to its caller.

Previously a throwing change subscriber made a sync adapter's `commit()` throw, a `reload()` of a live query over the source crash it, and — on the pooled path the framework hooks share — stopped delivery to every other subscriber of the same view.
