---
'@tanstack/electric-db-collection': patch
---

An on-demand load whose filter compares a JSON member, such as `eq(user.metadata.score, 50)`, no longer fails with "Compiler can't handle nested properties". The adapter sends Electric a test of the JSON column instead (`"metadata" IS NOT NULL`, or `IS NULL` under a `not`, so the negation selects the same rows), which selects every row the comparison can select, and leaves out the limit, so the live query filters and cuts the rows itself. An empty `inArray` on a member stays exact: it is FALSE on every row. The rewrite passes only through `and`, `or` and `not`. Any other expression that reads a member, such as `eq(eq(user.metadata.score, 5), false)`, restricts nothing, and neither does a negated `inArray` on a member whose list the query computes (`coalesce(user.metadata.allowed, [])`): that list can be empty where the JSON column is null, and then the negation is TRUE there.
