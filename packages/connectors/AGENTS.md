# AGENTS.md - packages/connectors

`@rag/connectors` implements the `Connector` interface from `@rag/core` (`validate`, `list`, `fetch`) for each source kind and exposes them only through `createConnector` in `src/factory.ts`. Repo-wide rules are in [`../../AGENTS.md`](../../AGENTS.md); `README.md` here has the per-connector auth and delta-API table.

- **New connector:** follow [Adding a new connector](#adding-a-new-connector) below: subdirectory under `src/`, a `case` in `factory.ts`, a `sourceKindEnum` value in `@rag/db` **plus** its migration, then docs and `env.example`. `git-markdown` is the smallest sibling to copy (`config.ts` zod schema, `index.ts`, `index.test.ts`).
- **The factory's `switch` is exhaustive** (`never` check). `custom` is rejected on purpose; the worker builds it directly with its staging and object stores. Missing Microsoft/Google credentials throw `ValidationError`, so a half-configured source fails at construction, not mid-sync.
- **Per-connector notes** are in `src/{gdrive,gmail,outlook,sharepoint}/AGENTS.md`. Read the one for the connector you touch before editing it.
- **Cursors are opaque base64(JSON)** built with `makeCursorCodec` (`src/util/cursor.ts`). A malformed cursor must surface as `ValidationError("invalid <name> cursor")`; do not hand-roll a codec. `list()` may exceed `maxItems` by one upstream page, because a truncated page's remainder would be skipped once the cursor moves on (`ConnectorListOptions` in `@rag/core`).
- **Map remote failures through `src/util/errors.ts`** to `ConnectorAuthError` / `ConnectorTransientError` so the worker can tell "stop retrying" from "retry"; both Graph and Google errors are read via `getHttpStatus` and the header helpers there, and gaxios 7 headers are a `Headers` instance, not a plain object.
- **Retry is for `fetch`-based connectors only.** `src/util/retry.ts` backs the Graph client and eCFR. `googleapis` retries on its own, so the Google connectors never use it; a new `fetch`-based connector should go through the same policy rather than its own loop.
- **Microsoft Graph throttling.** SharePoint and Outlook share the same Graph quota. The Graph client retries 429/503/504 honouring `Retry-After` (`packages/connectors/src/util/retry.ts`), but only up to 3 retries per call and 5 minutes of waiting per sync job; past that the job fails to pg-boss's own retry. Bulk re-syncs of huge libraries should still be staged.
- **Deletions are reported, not inferred.** Return tombstones in `ConnectorListResult.deletions` and oversize skips in `skippedOversize`; the pipeline removes documents and chunks from the former.
- **Tests:** co-located `*.test.ts` with mocked clients, no network. Run `pnpm --filter @rag/connectors test -- <name>`; downstream packages see this package through `dist/`, so rebuild it first.

## Adding a new connector

1. Implement the `Connector` interface from `@rag/core` (`validate`, `list`, `fetch` methods; delta sync is driven by the `cursor` passed to `list()`, not a separate method).
2. Add a subdirectory under `packages/connectors/src/<name>/`.
3. Add a `case` to `packages/connectors/src/factory.ts`. (Optionally also re-export the class from `packages/connectors/src/index.ts` — note `git-markdown` and `ecfr-part4` do not, and work fine, since callers go through `createConnector`.) Exception: `custom` (browser uploads) is deliberately rejected by `createConnector` — the worker builds it directly in `apps/worker/src/deps.ts` with its staging and object stores.
4. Extend `sourceKindEnum` in `packages/db/src/schema.ts` **and** the matching migration.
5. Document OAuth/credential setup in `docs/reference/CONNECTORS.md`.
6. Add env vars to `env.example`.
