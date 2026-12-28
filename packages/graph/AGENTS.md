# @rag/graph

The adapter between the GraphRAG engine (`@graphrag/engine`, repo `~/dev/graphrag`) and generic-rag's storage. It implements the engine's `GraphStore<AuthorizationScope>` on top of `@rag/db`.

## Boundary

- The engine knows nothing about labels, ACLs, sources or databases. Keep it that way: nothing here passes permission data into the engine.
- All permission logic lives in `@rag/db` `graph-visibility.ts`, which reuses the four filters hybrid search applies to chunks. This package never writes permission SQL. It resolves a request's visibility with `resolveGraphVisibility` and hands it to the `@rag/db` reads.
- Display names come only from the node key (`displayName` from the engine), never from builder input.
- Writes are validated with the engine's `validateDocumentGraph` before the database is touched; a bad graph throws `InvalidDocumentGraphError`.

## Reading a neighborhood

- `direction` decides which edges the walk follows, not which edges come back: once both endpoints of an edge are in the result, the edge is returned even if it points against `direction`. Callers that care should check `srcNodeId` and `dstNodeId`.
- Rows of a node or edge kind this engine version does not know (written by a newer engine) are dropped, along with edges that touch a dropped node; a start node of an unknown kind reads as missing. The database walk still passes through such items, so a returned node can be reachable only through a dropped one, and dropped nodes still count against `limit`. Nothing hidden is exposed: every returned item is visible through its own evidence.

## The vendored engine

`vendor/graphrag-engine-<version>.tgz` is a packed build of `@graphrag/engine`. It is temporary, until an air-gapped package registry is chosen. It lives under `packages/` because every app Dockerfile copies `packages` but no top-level `vendor/`.

To refresh it:

1. In `~/dev/graphrag`, bump the version and run `pnpm pack:vendor` (writes `dist-pack/graphrag-engine-<version>.tgz`).
2. Copy the tarball into `vendor/`, delete the old one, and update the `@graphrag/engine` dependency in `package.json` to the new filename.
3. Run `pnpm install` at the repo root and commit `pnpm-lock.yaml` with the change.

Changing an exported engine type is a breaking change for this package: bump the engine version and refresh the tarball in the same change.

## Tests

- `pnpm --filter @rag/graph test` runs the unit tests; the live test runs only with `TEST_DATABASE_URL` set. It creates and drops its own database, so point it at any Postgres you may create databases on, never a shared one.
