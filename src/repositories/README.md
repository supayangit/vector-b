# Repository conventions

Each domain repository exports named async functions that accept an optional
final `executor` (`pg.Pool` or transaction client). It defaults to the shared
pool. Pass the same transaction client to each repository operation that must
commit or roll back together with `withTransaction` from `src/config/pg.js`.

Repositories generate text IDs with `generateId()` when inserting. Each has a
row serializer that returns the existing API field names and date/null shape;
snake_case database columns stay internal. Validate and normalize values at the
repository boundary to preserve the former Mongoose rules, then map PostgreSQL
constraint errors with `src/db/errors.js`. Queries use parameters, and paginated
lists order by their requested sort keys plus a stable ID tiebreaker.
