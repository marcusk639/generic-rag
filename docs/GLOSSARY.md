---
title: Glossary
status: current
last_verified: 2026-10-21
answers: Who the people named in these docs are, and what the IDs, acronyms and terms used across docs/ mean.
read_when: A doc uses a name, gate number, class letter or acronym you don't recognise.
---

# Glossary

## People

These docs refer to people by role only, never by name.

| Role                 | Responsibility                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Operator             | Builds and operates rag-system: engineering, hosting, and day-to-day operations for a deployment.                                          |
| Tenant administrator | At the deploying organization. Administers its Microsoft 365 tenant (admin consent, app registrations) and signs off content for indexing. |
| Domain reviewer      | A qualified practitioner at the deploying organization. Authors and verifies the gold-set questions and is typically the first pilot user. |

## Launch gates and runbook items

Gate and item numbers are stable, and code comments cite some of them. Status lives in
[launch/LAUNCH-STATUS.md](launch/LAUNCH-STATUS.md); procedures live in [launch/LAUNCH-RUNBOOK.md](launch/LAUNCH-RUNBOOK.md).

| ID         | Meaning                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------- |
| P0 gate 0  | Production `GENERATION_SENSITIVE_POLICY` decision (`warn` vs `block`).                              |
| P0 gate 1  | Content audit: may every indexed document be shown to every staff member?                           |
| P0 gate 2  | Counsel and insurance-carrier sign-off (regulatory obligations and DPA adequacy).                   |
| P0 gate 3  | Backups exist off the database host and a restore has been proven.                                  |
| P0 gate 3a | The Microsoft 365 tenant has a SharePoint Online licence, and the source has been re-synced.        |
| Item 5     | Docs-gap digest / audit-log content privacy decision (`AUDIT_LOG_CONTENT`). Cited by `env.example`. |
| Item 8     | Audit-log destination and retention window. Cited by `env.example`.                                 |
| P1, P2     | Launch-runbook priority tiers below P0: should happen before or soon after first use.               |

## Data classes and content

| Term                              | Meaning                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sensitivity label                 | A runtime-configured catalogue entry (`sensitivity_labels`, `packages/core/src/labels.ts`): name, `rank` (escalation order only), optional `external_id` (e.g. a Purview label GUID) and `expose_source_url`. Names are company data, managed through `/admin/labels`; none appear in code. See [ARCHITECTURE.md](architecture/ARCHITECTURE.md#sensitivity-labels). |
| Label policy                      | Append-only versions (`label_policy_versions`) naming the allowed labels and the identifier / term escalation labels. Current = highest version. No policy or an empty allow-list indexes and serves nothing.                                                                                                                                                       |
| `LABELS_NEVER_ALLOW`              | Deploy-time ceiling (env): label names that may never be allowed, indexed or served, whatever the stored policy says.                                                                                                                                                                                                                                               |
| `label_source`                    | Per source: `declared` (the source's `label_id`), `file` (the file's own label, falling back to the declared one for an unlabelled file) or `file-required` (an unlabelled file is refused).                                                                                                                                                                        |
| Label sweep                       | The `rag.label_sweep` worker job: quarantines (`documents.quarantined_at`) documents the current policy no longer serves, with an `ingest_log` `quarantined` row. Only a re-ingest lifts it.                                                                                                                                                                        |
| Class A / B / C / D, `data_class` | Retired (migration 0026). Pre-0026 `ingest_log.doc_class` rows still hold A–D; `sources.data_class` is deprecated and unread; upgraded databases carry the equivalent `legacy-a`..`legacy-d` labels.                                                                                                                                                                |
| `content_type`                    | Librarian taxonomy for a document (`contentTypeEnum`). It is separate from sensitivity labels and must never be conflated with them.                                                                                                                                                                                                                                |
| `lifecycle_status`                | Free-text document state (`documents.lifecycle_status`, default `active`). Retrieval returns only `active` rows (`packages/db/src/hybrid-search.ts`); anything else, e.g. a Gate 1 withdrawal, is hidden.                                                                                                                                                           |
| Sensitive-data scanner            | Ingest-time, search-time and generation-time pattern scan (`packages/core/src/sensitive-scanner.ts`). Pattern sets: `us-identifiers` (always on) and the opt-in `us-tax`, chosen by `SENSITIVE_PATTERN_SETS`. Separate from the ingest redaction pack.                                                                                                              |
| Identifying vs contextual         | Scanner match kinds. Identifying (SSN, EIN, …) always blocks generation. Contextual (a form number next to an amount, `us-tax` set only) follows `GENERATION_SENSITIVE_POLICY`.                                                                                                                                                                                     |
| Scanner pack                      | Data-only bundle of patterns, validators and dispositions (`packs/<name>/pack.yaml`; default `packs/default`). Core enforces; packs supply policy.                                                                                                                                                                                                                  |

## Compliance

| Term                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Regulated records   | Records whose disclosure to a third party (including an external model) is restricted by the deployment's regulations. The obligations are listed in [compliance/REQUIREMENTS.md](compliance/REQUIREMENTS.md).                                                                                                                                                                                                                               |
| Practitioner review | Every generated answer is labelled "Draft — requires practitioner review" (`REVIEW_STATUS` in `packages/services/src/ask.ts`).                                                                                                                                                                                                                                                                                                               |
| CR-1 … CR-20        | Control requirements in [compliance/REQUIREMENTS.md](compliance/REQUIREMENTS.md); status in [compliance/CONTROL-STATUS.md](compliance/CONTROL-STATUS.md).                                                                                                                                                                                                                                                                                    |
| DPA                 | Data processing agreement with a vendor. On record: [compliance/vendor-dpa-google-gemini.md](compliance/vendor-dpa-google-gemini.md).                                                                                                                                                                                                                                                                                                        |
| QI, WISP            | Qualified Individual (the designated security officer) and Written Information Security Program (security-program terms).                                                                                                                                                                                                                                                                                                                    |
| `COMPLIANCE_MODE`   | `none` or `strict`. `strict` makes every safety layer mandatory and hard-fails boot if one is missing: a DPA file, content scanning, explicit pattern sets, `local` or approved `azure-openai` embeddings, approved Azure generation, no hosted reranker, enforcing protected-term screening, and the `block` sensitive-data policy. Full list: root `AGENTS.md`. Formerly `client-data`, still read as `strict` with a deprecation warning. |

## System terms

| Term        | Meaning                                                                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source      | One configured connector instance (`sources` row). Its config can't be edited; changing tenant or site means creating a new source with a new id.   |
| Principal   | An authenticated caller and its allowed source ids. Comes from `API_PRINCIPALS`, a scope token, or OIDC.                                            |
| Scope token | 60-second HS256 JWT minted by `rag-web` and the Teams bot, carrying a user's resolved source ids (`INTERNAL_SCOPE_JWT_SECRET[S]`).                  |
| BFF         | Backend-for-frontend. `apps/web` and `apps/teams-bot` call the API server-side, so no credential reaches the browser.                               |
| RRF         | Reciprocal rank fusion of the dense (pgvector HNSW) and sparse (tsvector) result lists.                                                             |
| Gold set    | Hand-verified evaluation questions in `tests/e2e/src/eval/gold-set.ts`. See [evaluation/EVAL-GOLD-SET-GUIDE.md](evaluation/EVAL-GOLD-SET-GUIDE.md). |
| SPO         | SharePoint Online. Without an SPO licence, Graph auth succeeds but every sync fails (`Tenant does not have a SPO license`).                         |
| KB          | The deployment's knowledge base: for the pilot, a SharePoint "Knowledge Base" library plus manual uploads.                                          |
