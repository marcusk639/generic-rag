---
title: "Spike: SharePoint ACL readability under Sites.Selected"
status: living-tracker
last_verified: 2026-12-23
answers: What the live-tenant spike for per-document SharePoint ACLs must establish (Q1–Q5), how to run the read-only probe, which output answers each question, and what B4 and B6 assume until it has run.
---

# Spike: SharePoint ACL readability under Sites.Selected

Task B0 of the [architecture gap closure plan](../../superpowers/plans/2026-12-23-architecture-gap-closure.md).
Per-document permission trimming (D-39, workstream B) copies each SharePoint item's permissions into the index. Before
B4 ships, five questions about what an app-only caller can read have to be answered against a real tenant.

**Status: not run. Q1–Q5 are unanswered.** No test site or app credentials were available when the probe was
written. Until someone runs it and fills in [Results](#results), B4 and B6 follow the assumptions in
[What B4 and B6 assume](#what-b4-and-b6-assume-until-the-probe-runs).

## The questions

| Q   | Question                                                                                                                                                                                         | Why it matters                                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | With `Sites.Selected` (role `read`) on one site, does `GET /drives/{d}/items/{i}/permissions` succeed app-only, and is the list complete?                                                        | Graph documents only `Files.Read.All` or `Sites.Read.All`, and says a non-owner caller sees only the sharing permissions that apply to the caller. |
| Q2  | Does SharePoint REST `/_api/web/sitegroups/getbyid({id})/users` accept an app-only token for `https://{siteHost}/.default` obtained with (a) a certificate and (b) a managed-identity assertion? | Graph v1.0 cannot list classic site-group members, and SharePoint app-only REST requires a certificate.                                            |
| Q3  | In those REST results, how do users, Entra groups and "Everyone except external users" appear (`LoginName` claim formats; is there an Entra object id field)?                                    | Decides the mapping to `user:`, `group:` and `tenant:`.                                                                                            |
| Q4  | Does a permission-only change appear in drive delta without the `Prefer: deltashowsharingchanges` headers?                                                                                       | With the headers, Microsoft says the app needs `Sites.FullControl.All`.                                                                            |
| Q5  | Does `GET /users/{oid}/transitiveMemberOf/microsoft.graph.group?$select=id` work app-only with `GroupMember.Read.All` plus `User.Read.All`?                                                      | Groups are resolved at query time.                                                                                                                 |

**If Q1 fails under `Sites.Selected`, stop workstream B and escalate to the security owner.** The only alternative is
tenant-wide `Files.Read.All` or `Sites.Read.All`.

## The probe

`scripts/spikes/sharepoint-acl-probe.ts` asks all five questions of one site and prints one JSON report. The file's
header is the reference for flags, environment and exit codes.

- **Read-only.** Every request is an HTTP `GET` (`createGetOnlyHttp` in `scripts/spikes/acl-probe-run.ts` exposes
  nothing else) to the Graph host or the site's own SharePoint host; any other host is refused before a token is
  requested. It never sends the `deltashowsharingchanges` headers.
- **No secrets in output.** Tokens stay in the `Authorization` header. A token or network failure is reported by its
  message only, never its cause.
- **Redacted by default.** GUIDs, emails, names, site and file paths and delta cursors are replaced by stable
  placeholders (`redactReport` in `scripts/spikes/acl-probe-mapping.ts`), so ids still line up across sections. `--raw`
  prints real values for comparing against "Manage access" on your own machine. Never paste raw output.
- **Same credentials as the worker.** It reads `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_AUTH` and the matching
  certificate or managed-identity variables through `loadMicrosoftConfig`, `M365_CLOUD` and `AZURE_CLOUD` through the
  cloud profile, and gets tokens from the connectors' `createTokenProvider`.
- **The mapping it reports is the plan's assumption.** `q1.items[].permissions[].principals` and
  `q3.members[].principal` apply D-39 as written, so a run shows where that assumption breaks. The offline tests in
  `scripts/spikes/*.test.ts` cover argument parsing, the mapping, redaction and the report against a fake tenant. They
  do not answer any question.

## How to run it

### 1. Prepare the test site

Grant the app registration `Sites.Selected` with role `read` on this one site, plus the application permissions
`GroupMember.Read.All` and `User.Read.All` (for Q5 and the Q3 UPN lookup). Nothing tenant-wide. Then create six items
in the site's default document library:

| Item | Permission setup                                                 |
| ---- | ---------------------------------------------------------------- |
| 1    | Inherited permissions (nothing changed).                         |
| 2    | Broken inheritance, shared with one user only.                   |
| 3    | Broken inheritance, granted to one Entra security group.         |
| 4    | Broken inheritance, granted to the site's Members group.         |
| 5    | An organization ("people in your organization") sharing link.    |
| 6    | Broken inheritance, granted to "Everyone except external users". |

Note each item's id (`GET /drives/{d}/root/children?$select=id,name`) and the oid of a user who is in at least two
groups.

### 2. Build and run

```bash
pnpm install && pnpm -r build
export MS_TENANT_ID=… MS_CLIENT_ID=… MS_AUTH=certificate MS_CLIENT_CERT_PATH=/path/to/app.pem
# M365_CLOUD=gcchigh AZURE_CLOUD=usgovernment for a Government tenant
```

| Run | Command                                                                                                                                                      | Answers           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| 1   | `npx tsx scripts/spikes/sharepoint-acl-probe.ts --site <id> --item <1> … --item <6> --user <oid> > run1.json` (certificate)                                  | Q1, Q2(a), Q3, Q5 |
| 1r  | The same with `--raw > run1.raw.json`; keep it local, compare it with each item's "Manage access" panel and take a screenshot per item                       | Q1 completeness   |
| 2   | Run 1's command inside the Azure workload (a Container Apps job) with `MS_AUTH=managed-identity` and `MS_MANAGED_IDENTITY_CLIENT_ID`                         | Q2(b)             |
| 3   | Run 1's command; copy the `--delta-link` printed on stderr. Change only the permissions of one item (for example remove the user from item 2), wait a minute | Q4 baseline       |
| 4   | `… --site <id> --delta-link '<from run 3>' --changed-item <that item id> > run4.json`                                                                        | Q4                |

A secret (`MS_AUTH=secret`) can answer Q1 and Q5, but SharePoint app-only REST is expected to reject it, so Q2 needs
the certificate and managed-identity runs.

### 3. Read the answers

| Q   | Field in the report                                                                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | `verdicts.q1.permissionsReadable` (`false` names the failing item in `q1.items[].status` / `error`). Completeness is manual: each item's `q1.items[].permissions` must match its "Manage access" panel.                      |
| Q2  | `verdicts.q2.restAccepted` with `verdicts.q2.authKind`: run 1 is (a), run 2 is (b). A token failure shows as `q2.groups[].error` starting with `token:`.                                                                     |
| Q3  | `q3.members[]`: `claimKind`, `loginName`, `fields`, `guidFields`, `principal`, `basis`. `verdicts.q3.userObjectIdFields` lists user fields holding a GUID; empty means users carry no Entra object id and need a UPN lookup. |
| Q4  | Run 4's `verdicts.q4.permissionChangeInDelta`.                                                                                                                                                                               |
| Q5  | `verdicts.q5.works` and `groupCount`; `q5.pages` above 1 shows paging worked.                                                                                                                                                |

## What B4 and B6 assume until the probe runs

These are the plan's assumptions, not results. Each line says what changes if the run contradicts it.

| Q   | Assumption                                                                                                                                                                                      | If the run says otherwise                                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Q1  | Item permissions are readable app-only under `Sites.Selected` and complete.                                                                                                                     | Stop workstream B; escalate to the security owner.                                            |
| Q2  | (a) A certificate token works. (b) Unknown.                                                                                                                                                     | If (b) fails, B4 requires `MS_AUTH=certificate` for sources with `enforcePermissions`.        |
| Q3  | D-39: `grantedToV2.user`/`.group` map to `user:<oid>`/`group:<oid>`; site groups are expanded; `spo-grid-all-users/<tid>` maps to `tenant:<tid>`; anonymous and organization links are ignored. | B4's mapper follows the observed claims; anything it cannot map makes the reading unreadable. |
| Q4  | No: a permission-only change does not appear in delta without the headers.                                                                                                                      | If yes, B6 can also react to delta; otherwise B6's scheduled refresh is the only change path. |
| Q5  | Works with `GroupMember.Read.All` and `User.Read.All`, with paging.                                                                                                                             | B3's group resolver needs a different permission or endpoint.                                 |

UNVERIFIED: whether SharePoint REST users carry an Entra object id field. The probe's mapper maps a user only through
a GUID-valued `AadObjectId` field or a Graph UPN lookup, never through the bare UPN. Run 1's
`verdicts.q3.userObjectIdFields` settles it.

## Results

UNVERIFIED: not run. Fill in each row from the runs above, then replace the status line at the top.

| Q     | Answer | Evidence (run, field) |
| ----- | ------ | --------------------- |
| Q1    |        |                       |
| Q2(a) |        |                       |
| Q2(b) |        |                       |
| Q3    |        |                       |
| Q4    |        |                       |
| Q5    |        |                       |

### Redacted output

Paste `run1.json`, `run2.json` and `run4.json` here (the default, redacted output only). B4's test fixtures come from
these.

### "Manage access" screenshots

One per item, from run 1r.
