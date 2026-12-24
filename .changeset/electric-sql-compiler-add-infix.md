---
'@tanstack/electric-db-collection': patch
---

Compile the `add` query operator as a binary infix `+` expression in `compileSQL` instead of emitting invalid prefix `+(lhs,rhs)` PostgreSQL syntax, preserving parenthesization in nested expressions and enforcing binary arity.
