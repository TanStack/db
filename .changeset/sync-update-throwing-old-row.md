---
'@tanstack/db': patch
---

A sync update whose old row throws on a read (a revoked Proxy such as an escaped Immer draft, or a getter that throws once disposed) now applies and publishes. The commit cannot compare the old and new values, so it warns once (warning 266) and publishes the row as changed. Before, the commit threw after the visible row had changed: subscribers did not receive the update, the commit returned no receipt, and an index kept the old entry, so an indexed `where` returned the row under its old value.
