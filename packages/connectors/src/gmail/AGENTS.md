# Gmail connector

Message-based connector over the Gmail API. Implements the `Connector` interface (`validate`/`list`/`fetch`) from `@rag/core`.

- `client.ts` — Gmail API calls; `config.ts` — credential/env parsing; `index.ts` — the `Connector` impl.
- **Has a local `parse.ts`** of header and MIME helpers. Message bodies are extracted inline (plain text preferred, HTML converted to text) and emitted as `text/plain`, not routed through the Python file parser; attachments are emitted as their own documents.
- googleapis calls go through `../util/google-call.ts` (`googleCall`), which maps errors and deliberately adds no retry: googleapis retries on its own. In delta mode, only a 404/410 message read is skipped; any other failure fails the page so the cursor does not advance.
- Delta sync uses an opaque base64(JSON) cursor via the shared `../util/cursor.ts` (`CursorCodec`); paging via `../util/paginate.ts`. Don't hand-roll either.
- Registered in `../factory.ts` and `../index.ts`.
