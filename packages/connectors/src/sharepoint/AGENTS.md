# SharePoint connector

File/document-library connector over the Microsoft Graph API. Implements the `Connector` interface (`validate`/`list`/`fetch`) from `@rag/core`.

- `client.ts` — Graph API calls; `config.ts` — credential/env parsing; `index.ts` — the `Connector` impl.
- Document content is fetched and handed to the **Python parser sidecar** for markdown conversion — no local `parse.ts`.
- **Shares the Microsoft Graph quota with the Outlook connector** — bulk re-syncs of both at once will hit 429s faster. `client.ts` (`GraphClient`) retries 429/503/504 honouring `Retry-After` through `../util/retry.ts`, bounded at 5 minutes of waiting per sync job; stage large syncs.
- Delta sync uses an opaque base64(JSON) cursor via the shared `../util/cursor.ts` (`CursorCodec`); paging via `../util/paginate.ts`. Don't hand-roll either.
- Registered in `../factory.ts` and `../index.ts`.
- `file-label.ts` reads each file's Purview label (`POST .../extractSensitivityLabels`, via `GraphReader.postAction`) only when the source's `label_source` is `file`/`file-required` (`SharePointConnectorOptions.readFileLabels`, set by the factory). Every uncertain outcome is `unreadable` or `protected` and the gate refuses the file, which is then never downloaded; never map an error to `unlabelled`. Tests stub Graph; no live calls. Details in `docs/reference/CONNECTORS.md` ("File sensitivity labels").
- `permissions.ts` + `site-groups.ts` read item permissions into `SourceDocument.acl` (D-39) when the source's `enforcePermissions` is true (`SharePointConnectorOptions.readPermissions`, set by the factory); `readAcl` reads them without downloading content. The principal mapping is PROVISIONAL until the B0 live spike runs. Every failure is `unreadable`, never an empty `resolved`; log ids and reason codes only. Fixtures are hand-written, not captured tenant data. Details in `docs/reference/CONNECTORS.md` ("Item permissions").
