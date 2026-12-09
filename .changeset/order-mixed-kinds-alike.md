---
'@tanstack/db': patch
---

Order a column that mixes kinds of values the same way with and without an index. An `orderBy` without an index now orders a Date as its timestamp among numbers (before, every number came first), orders a Date or a Temporal value beside an array, a binary value or a plain object by kind (before, by which value the runtime saw first, so the order could change between sessions), puts every string after numbers and objects (before, a numeric string was compared as a number and other strings tied with numbers), and puts `NaN` and an invalid Date after the numbers only (before, after every value). Numbers, bigints and booleans still order by value without an index, and an index now orders them by value too, with a Date as its timestamp (before, an index put every bigint first, then every boolean, then numbers and Dates, so `10n` came before `2`). Columns that hold one kind of value keep their order.
